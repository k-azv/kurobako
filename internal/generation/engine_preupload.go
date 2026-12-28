package generation

import (
	"context"
	"slices"
	"sync"
)

type preUploadResult struct {
	uploader FileUploader
	refs     []uploadedMediaRef
	epoch    int
}

type preUploadFlight struct {
	done     chan struct{}
	cancel   context.CancelFunc
	waiters  int
	canceled bool
	result   preUploadResult
	err      error
}

// taskPreUploadState 为同一 batch_id（或单输出 task_id）协调单次预上传与按 (epoch, expectedRef) 共享失效刷新
type taskPreUploadState struct {
	mu       sync.Mutex
	ready    bool
	epoch    int
	uploader FileUploader
	refs     []uploadedMediaRef
	inflight *preUploadFlight
}

func preUploadKey(taskID, batchID string) string {
	if batchID != "" {
		return "b:" + batchID
	}
	return "t:" + taskID
}

func cloneUploadedMediaRefs(refs []uploadedMediaRef) []uploadedMediaRef {
	if len(refs) == 0 {
		return nil
	}
	return slices.Clone(refs)
}

func (state *taskPreUploadState) acquire(
	ctx context.Context,
	baseCtx context.Context,
	upload func(context.Context) (FileUploader, []uploadedMediaRef, error),
) (preUploadResult, error) {
	for {
		if err := ctx.Err(); err != nil {
			return preUploadResult{}, err
		}
		state.mu.Lock()
		if state.inflight != nil {
			flight := state.inflight
			if flight.canceled {
				done := flight.done
				state.mu.Unlock()
				select {
				case <-done:
					continue
				case <-ctx.Done():
					return preUploadResult{}, ctx.Err()
				}
			}
			flight.waiters++
			state.mu.Unlock()
			return state.waitFlight(ctx, flight)
		}
		if state.ready {
			res := preUploadResult{
				uploader: state.uploader,
				refs:     cloneUploadedMediaRefs(state.refs),
				epoch:    state.epoch,
			}
			state.mu.Unlock()
			return res, nil
		}
		flight := state.startFlightLocked(baseCtx, upload)
		state.mu.Unlock()
		return state.waitFlight(ctx, flight)
	}
}

func (state *taskPreUploadState) refresh(
	ctx context.Context,
	baseCtx context.Context,
	usedEpoch int,
	refreshFn func(context.Context) (FileUploader, []uploadedMediaRef, error),
) (preUploadResult, error) {
	for {
		if err := ctx.Err(); err != nil {
			return preUploadResult{}, err
		}
		state.mu.Lock()
		if state.inflight != nil {
			flight := state.inflight
			if flight.canceled {
				done := flight.done
				state.mu.Unlock()
				select {
				case <-done:
					continue
				case <-ctx.Done():
					return preUploadResult{}, ctx.Err()
				}
			}
			flight.waiters++
			state.mu.Unlock()
			return state.waitFlight(ctx, flight)
		}
		if state.ready && state.epoch > usedEpoch {
			res := preUploadResult{
				uploader: state.uploader,
				refs:     cloneUploadedMediaRefs(state.refs),
				epoch:    state.epoch,
			}
			state.mu.Unlock()
			return res, nil
		}
		flight := state.startFlightLocked(baseCtx, refreshFn)
		state.mu.Unlock()
		return state.waitFlight(ctx, flight)
	}
}

func (state *taskPreUploadState) startFlightLocked(
	baseCtx context.Context,
	run func(context.Context) (FileUploader, []uploadedMediaRef, error),
) *preUploadFlight {
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	flightCtx, cancel := context.WithCancel(baseCtx)
	flight := &preUploadFlight{
		done:    make(chan struct{}),
		cancel:  cancel,
		waiters: 1,
	}
	state.inflight = flight
	go func() {
		defer cancel()
		uploader, refs, err := run(flightCtx)
		state.mu.Lock()
		if err == nil && !flight.canceled {
			state.epoch++
			state.ready = true
			state.uploader = uploader
			state.refs = cloneUploadedMediaRefs(refs)
			flight.result = preUploadResult{
				uploader: uploader,
				refs:     cloneUploadedMediaRefs(refs),
				epoch:    state.epoch,
			}
		} else if err != nil {
			flight.err = err
		} else {
			flight.err = context.Canceled
		}
		if state.inflight == flight {
			state.inflight = nil
		}
		close(flight.done)
		state.mu.Unlock()
	}()
	return flight
}

func (state *taskPreUploadState) waitFlight(ctx context.Context, flight *preUploadFlight) (preUploadResult, error) {
	select {
	case <-flight.done:
		return preUploadResult{
			uploader: flight.result.uploader,
			refs:     cloneUploadedMediaRefs(flight.result.refs),
			epoch:    flight.result.epoch,
		}, flight.err
	case <-ctx.Done():
		state.mu.Lock()
		flight.waiters--
		var cancel context.CancelFunc
		if flight.waiters == 0 && !flight.canceled {
			flight.canceled = true
			cancel = flight.cancel
		}
		state.mu.Unlock()
		if cancel != nil {
			cancel()
		}
		return preUploadResult{}, ctx.Err()
	}
}

func (engine *taskEngine) preUploadStateFor(key string) (*taskPreUploadState, context.Context) {
	engine.mu.Lock()
	defer engine.mu.Unlock()
	if engine.preUploads == nil {
		engine.preUploads = map[string]*taskPreUploadState{}
	}
	state := engine.preUploads[key]
	if state == nil {
		state = &taskPreUploadState{}
		engine.preUploads[key] = state
	}
	return state, engine.ctx
}

// maybeReleasePreUploadState 仅在无在途预上传且同批再无 pending/submitting 兄弟时释放共享状态，防止单个兄弟终态误伤同批预上传
func (engine *taskEngine) maybeReleasePreUploadState(taskID, batchID string) {
	if engine == nil || taskID == "" {
		return
	}
	key := preUploadKey(taskID, batchID)
	if batchID != "" && engine.service != nil && engine.service.store != nil {
		ctx, cancel := context.WithTimeout(context.Background(), mediaDBTimeout)
		hasActive, err := countTasks(ctx, engine.service.store,
			`SELECT COUNT(*) FROM generation_tasks WHERE batch_id != '' AND batch_id=? AND status IN ('pending','submitting')`,
			batchID,
		)
		cancel()
		if err != nil || hasActive {
			return
		}
	}
	engine.mu.Lock()
	state := engine.preUploads[key]
	if state != nil {
		state.mu.Lock()
		inUse := state.inflight != nil
		state.mu.Unlock()
		if inUse {
			engine.mu.Unlock()
			return
		}
		delete(engine.preUploads, key)
	}
	engine.mu.Unlock()
}

func (engine *taskEngine) acquireTaskPreUpload(
	ctx context.Context,
	record TaskRecord,
	protocol MediaProtocol,
	conn Connection,
) (preUploadResult, error) {
	state, baseCtx := engine.preUploadStateFor(preUploadKey(record.ID, record.BatchID))
	return state.acquire(ctx, baseCtx, func(flightCtx context.Context) (FileUploader, []uploadedMediaRef, error) {
		uploadCtx, cancel := context.WithTimeout(flightCtx, preUploadTimeout)
		defer cancel()
		return engine.preUploadMedia(uploadCtx, record, protocol, conn)
	})
}

func (engine *taskEngine) refreshTaskPreUpload(
	ctx context.Context,
	record TaskRecord,
	protocol MediaProtocol,
	resolved ResolvedMediaBinding,
	invalidateConn Connection,
	uploader FileUploader,
	usedEpoch int,
	usedRefs []uploadedMediaRef,
	taskErr *TaskError,
) (preUploadResult, error) {
	state, baseCtx := engine.preUploadStateFor(preUploadKey(record.ID, record.BatchID))
	return state.refresh(ctx, baseCtx, usedEpoch, func(flightCtx context.Context) (FileUploader, []uploadedMediaRef, error) {
		if err := engine.invalidateUploadedRefs(flightCtx, invalidateConn, uploader, usedRefs, taskErr); err != nil {
			return uploader, nil, err
		}
		provider, ok := engine.service.providerCopy(record.ProviderID)
		if !ok {
			return uploader, nil, &TaskError{Code: CodeProviderMissing}
		}
		uploadConn := engine.service.mediaConnectionForRecord(record, provider, resolved)
		uploadCtx, cancel := context.WithTimeout(flightCtx, preUploadTimeout)
		defer cancel()
		return engine.preUploadMedia(uploadCtx, record, protocol, uploadConn)
	})
}
