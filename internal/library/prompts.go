package library

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/platform"
)

const promptColumns = `id,scope,COALESCE(project_id,''),COALESCE(folder_id,''),name,node_kind,provider_id,model_id,input_mode,prompt,params_json,created_at,updated_at`
const attachmentColumns = `id,saved_prompt_id,slot_index,role,kind,name,blob_id`

func promptFromRow(row []any) (SavedPrompt, error) {
	if len(row) != 13 {
		return SavedPrompt{}, fmt.Errorf("library: expected 13 saved prompt columns")
	}
	id, idOK := row[0].(string)
	scope, scopeOK := row[1].(string)
	projectID, projectOK := row[2].(string)
	folderID, folderOK := row[3].(string)
	name, nameOK := row[4].(string)
	nodeKind, nodeOK := row[5].(string)
	providerID, providerOK := row[6].(string)
	modelID, modelOK := row[7].(string)
	inputMode, inputOK := row[8].(string)
	rawPrompt, promptOK := row[9].(string)
	paramsJSON, paramsOK := row[10].(string)
	createdAt, createdOK := row[11].(int64)
	updatedAt, updatedOK := row[12].(int64)
	if !idOK || !scopeOK || !projectOK || !folderOK || !nameOK || !nodeOK ||
		!providerOK || !modelOK || !inputOK || !promptOK || !paramsOK ||
		!createdOK || !updatedOK {
		return SavedPrompt{}, fmt.Errorf("library: stored saved prompt has unexpected column types")
	}
	promptTokens, err := asset.DecodeArchivedPromptTokens(rawPrompt)
	if err != nil {
		return SavedPrompt{}, fmt.Errorf("library: stored saved prompt tokens are invalid: %w", err)
	}
	return SavedPrompt{
		ID: id, Scope: scope, ProjectID: projectID, FolderID: folderID,
		Name: name, NodeKind: nodeKind, ProviderID: providerID, ModelID: modelID,
		InputMode: inputMode, Prompt: promptTokens, ParamsJSON: paramsJSON,
		Attachments: []SavedPromptAttachment{},
		CreatedAt:   createdAt, UpdatedAt: updatedAt,
	}, nil
}

func attachmentFromRow(row []any) (SavedPromptAttachment, string, error) {
	if len(row) != 7 {
		return SavedPromptAttachment{}, "", fmt.Errorf("library: expected 7 saved prompt attachment columns")
	}
	id, idOK := row[0].(string)
	promptID, promptOK := row[1].(string)
	slotIndex, slotOK := row[2].(int64)
	role, roleOK := row[3].(string)
	kind, kindOK := row[4].(string)
	name, nameOK := row[5].(string)
	blobID, blobOK := row[6].(string)
	if !idOK || !promptOK || !slotOK || !roleOK || !kindOK || !nameOK || !blobOK {
		return SavedPromptAttachment{}, "", fmt.Errorf("library: stored saved prompt attachment has unexpected column types")
	}
	return SavedPromptAttachment{
		ID: id, SlotIndex: int(slotIndex), Role: role, Kind: kind,
		Name: name, BlobID: blobID,
	}, promptID, nil
}

func attachmentBlobIDs(attachments []SavedPromptAttachment) []string {
	blobIDs := make([]string, 0, len(attachments))
	for _, attachment := range attachments {
		blobIDs = append(blobIDs, attachment.BlobID)
	}
	return blobIDs
}

func hydrateAttachments(attachments []SavedPromptAttachment, blobs map[string]asset.Blob) {
	for index := range attachments {
		if blob, ok := blobs[attachments[index].BlobID]; ok {
			attachments[index].Media = mediaPreview(blob, attachments[index].Name)
		}
	}
}

func (service *Service) savedPromptByID(ctx context.Context, id string) (SavedPrompt, error) {
	rows, err := service.store.Query(ctx, `SELECT `+promptColumns+` FROM saved_prompts WHERE id=?`, id)
	if err != nil {
		return SavedPrompt{}, err
	}
	if len(rows.Values) == 0 {
		return SavedPrompt{}, fmt.Errorf("%w: %s", ErrPromptNotFound, id)
	}
	return promptFromRow(rows.Values[0])
}

func (service *Service) loadSavedPromptAttachments(ctx context.Context, prompt SavedPrompt) (SavedPrompt, error) {
	rows, err := service.store.Query(ctx, `SELECT `+attachmentColumns+`
		FROM saved_prompt_attachments WHERE saved_prompt_id=? ORDER BY slot_index`, prompt.ID)
	if err != nil {
		return SavedPrompt{}, err
	}
	prompt.Attachments = []SavedPromptAttachment{}
	for _, row := range rows.Values {
		attachment, _, err := attachmentFromRow(row)
		if err != nil {
			return SavedPrompt{}, err
		}
		prompt.Attachments = append(prompt.Attachments, attachment)
	}
	blobs, err := service.assets.GetBlobs(ctx, attachmentBlobIDs(prompt.Attachments))
	if err != nil {
		return SavedPrompt{}, err
	}
	hydrateAttachments(prompt.Attachments, blobs)
	return prompt, nil
}

func (service *Service) SavePromptFromAsset(ctx context.Context, input SavePromptFromAssetInput) (SavedPrompt, error) {
	if err := service.requireAssets(); err != nil {
		return SavedPrompt{}, err
	}
	var prompt SavedPrompt
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		if err := service.validateScope(ctx, input.Scope, input.ProjectID); err != nil {
			return err
		}
		if err := service.targetFolder(ctx, input.FolderID, input.Scope, input.ProjectID); err != nil {
			return err
		}
		name, err := cleanName(input.Name)
		if err != nil {
			return err
		}
		if service.nodeContent == nil {
			return errNodeContentUnavailable
		}
		sourceNodeID := strings.TrimSpace(input.SourceNodeID)
		if sourceNodeID == "" {
			return platform.NewAppError("source_node_id_required", nil)
		}
		if err := service.nodeContent.VerifyCurrentNodeContent(ctx, sourceNodeID, input.SourceAssetID, input.NodeKind); err != nil {
			return err
		}
		source, err := service.assets.GetAsset(ctx, input.SourceAssetID)
		if err != nil {
			return err
		}
		metadata, err := service.assets.GetAssetMetadata(ctx, input.SourceAssetID)
		if err != nil {
			return err
		}
		if metadata == nil {
			return fmt.Errorf("%w: %s", ErrNoAssetMetadata, input.SourceAssetID)
		}
		paramsJSON := metadata.ParamsJSON
		if strings.TrimSpace(paramsJSON) == "" {
			paramsJSON = "{}"
		}
		var params map[string]string
		if err := json.Unmarshal([]byte(paramsJSON), &params); err != nil || params == nil {
			return platform.NewAppError("invalid_params_json", nil)
		}
		nodeKind := input.NodeKind
		if nodeKind == "" {
			nodeKind = source.Kind
		}
		if nodeKind != source.Kind {
			return platform.NewAppError("source_node_kind_mismatch", nil)
		}
		metadataInputs := make(map[int]asset.AssetMetadataInput, len(metadata.Inputs))
		for _, metadataInput := range metadata.Inputs {
			metadataInputs[metadataInput.SlotIndex] = metadataInput
		}
		selected := make([]asset.AssetMetadataInput, 0, len(input.SelectedSlotIndices))
		seen := make(map[int]bool, len(input.SelectedSlotIndices))
		attachmentBlobs := make(map[string]asset.Blob, len(input.SelectedSlotIndices))
		for _, slotIndex := range input.SelectedSlotIndices {
			if seen[slotIndex] {
				continue
			}
			seen[slotIndex] = true
			metadataInput, ok := metadataInputs[slotIndex]
			if !ok || metadataInput.Kind != "image" || metadataInput.Removed ||
				metadataInput.InputAssetID == "" || metadataInput.InputBlobID == "" {
				return fmt.Errorf("%w: slot %d", ErrAttachmentRemoved, slotIndex)
			}
			inputAsset, err := service.assets.GetAsset(ctx, metadataInput.InputAssetID)
			if err != nil && !errors.Is(err, asset.ErrAssetNotFound) {
				return err
			}
			if err != nil || inputAsset.BlobID != metadataInput.InputBlobID {
				return fmt.Errorf("%w: slot %d", ErrAttachmentRemoved, slotIndex)
			}
			blob, err := service.assets.GetBlob(ctx, metadataInput.InputBlobID)
			if errors.Is(err, asset.ErrBlobNotFound) {
				return fmt.Errorf("%w: slot %d", ErrAttachmentRemoved, slotIndex)
			}
			if err != nil {
				return err
			}
			attachmentBlobs[metadataInput.InputBlobID] = blob
			selected = append(selected, metadataInput)
		}

		savedSlotByArchivedIndex := make(map[int]int, len(selected))
		for index, metadataInput := range selected {
			savedSlotByArchivedIndex[metadataInput.SlotIndex] = index
		}
		savedTokens := rewriteSavedPromptTokens(metadata.Prompt, metadataInputs, savedSlotByArchivedIndex)
		encodedPrompt, err := asset.EncodeArchivedPromptTokens(savedTokens)
		if err != nil {
			return err
		}

		now := time.Now().UnixMilli()
		prompt = SavedPrompt{
			ID: rand.Text(), Scope: input.Scope, ProjectID: input.ProjectID,
			FolderID: input.FolderID, Name: name, NodeKind: nodeKind,
			ProviderID: metadata.ProviderID, ModelID: metadata.ModelID,
			InputMode: metadata.InputMode, Prompt: savedTokens,
			ParamsJSON: paramsJSON, Attachments: make([]SavedPromptAttachment, 0, len(selected)),
			CreatedAt: now, UpdatedAt: now,
		}
		statements := []sqlite.Statement{{
			SQL: `INSERT INTO saved_prompts(
				id,scope,project_id,folder_id,name,node_kind,provider_id,
				model_id,input_mode,prompt,params_json,created_at,updated_at
			) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			Args: []any{
				prompt.ID, prompt.Scope, nullIfEmpty(prompt.ProjectID), nullIfEmpty(prompt.FolderID),
				prompt.Name, prompt.NodeKind, prompt.ProviderID, prompt.ModelID,
				prompt.InputMode, encodedPrompt, prompt.ParamsJSON, now, now,
			},
		}}
		for index, metadataInput := range selected {
			attachment := SavedPromptAttachment{
				ID: rand.Text(), SlotIndex: index, Role: metadataInput.Role,
				Kind: metadataInput.Kind, Name: metadataInput.Name,
				BlobID: metadataInput.InputBlobID,
			}
			prompt.Attachments = append(prompt.Attachments, attachment)
			statements = append(statements, sqlite.Statement{
				SQL: `INSERT INTO saved_prompt_attachments(
					id,saved_prompt_id,slot_index,role,kind,name,blob_id
				) VALUES(?,?,?,?,?,?,?)`,
				Args: []any{
					attachment.ID, prompt.ID, attachment.SlotIndex, attachment.Role,
					attachment.Kind, attachment.Name, attachment.BlobID,
				},
			})
		}
		statements = appendProjectTouch(statements, prompt.Scope, prompt.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		hydrateAttachments(prompt.Attachments, attachmentBlobs)
		return nil
	})
	if err != nil {
		return SavedPrompt{}, err
	}
	service.publish(prompt.ID, "created")
	return prompt, nil
}

func (service *Service) GetSavedPrompt(ctx context.Context, id string) (SavedPrompt, error) {
	if err := service.requireAssets(); err != nil {
		return SavedPrompt{}, err
	}
	prompt, err := service.savedPromptByID(ctx, id)
	if err != nil {
		return SavedPrompt{}, err
	}
	return service.loadSavedPromptAttachments(ctx, prompt)
}

func (service *Service) GetAuthorizedSavedPrompt(ctx context.Context, id, targetProjectID string) (SavedPrompt, error) {
	prompt, err := service.GetSavedPrompt(ctx, id)
	if err != nil {
		return SavedPrompt{}, err
	}
	if err := authorizeScope(prompt.Scope, prompt.ProjectID, targetProjectID); err != nil {
		return SavedPrompt{}, err
	}
	return prompt, nil
}

func (service *Service) RenameSavedPrompt(ctx context.Context, id, name string) (SavedPrompt, error) {
	if err := service.requireAssets(); err != nil {
		return SavedPrompt{}, err
	}
	var prompt SavedPrompt
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.savedPromptByID(ctx, id)
		if err != nil {
			return err
		}
		current, err = service.loadSavedPromptAttachments(ctx, current)
		if err != nil {
			return err
		}
		cleaned, err := cleanName(name)
		if err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL:  "UPDATE saved_prompts SET name=?,updated_at=? WHERE id=?",
			Args: []any{cleaned, now, id},
		}}, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		current.Name = cleaned
		current.UpdatedAt = now
		prompt = current
		return nil
	})
	if err != nil {
		return SavedPrompt{}, err
	}
	service.publish(prompt.ID, "updated")
	return prompt, nil
}

func (service *Service) MoveSavedPrompt(ctx context.Context, id, folderID string) (SavedPrompt, error) {
	if err := service.requireAssets(); err != nil {
		return SavedPrompt{}, err
	}
	var prompt SavedPrompt
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.savedPromptByID(ctx, id)
		if err != nil {
			return err
		}
		current, err = service.loadSavedPromptAttachments(ctx, current)
		if err != nil {
			return err
		}
		if err := service.targetFolder(ctx, folderID, current.Scope, current.ProjectID); err != nil {
			return err
		}
		now := time.Now().UnixMilli()
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL:  "UPDATE saved_prompts SET folder_id=?,updated_at=? WHERE id=?",
			Args: []any{nullIfEmpty(folderID), now, id},
		}}, current.Scope, current.ProjectID, now)
		if _, err := service.store.Transaction(ctx, statements); err != nil {
			return err
		}
		current.FolderID = folderID
		current.UpdatedAt = now
		prompt = current
		return nil
	})
	if err != nil {
		return SavedPrompt{}, err
	}
	service.publish(prompt.ID, "updated")
	return prompt, nil
}

func (service *Service) DeleteSavedPrompt(ctx context.Context, id string) error {
	if err := service.requireAssets(); err != nil {
		return err
	}
	var blobIDs []string
	err := service.store.WithWrite(ctx, func(ctx context.Context) error {
		current, err := service.savedPromptByID(ctx, id)
		if err != nil {
			return err
		}
		rows, err := service.store.Query(ctx, `SELECT blob_id FROM saved_prompt_attachments
			WHERE saved_prompt_id=? ORDER BY slot_index`, id)
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			if len(row) != 1 {
				return fmt.Errorf("library: expected one attachment blob column")
			}
			blobID, ok := row[0].(string)
			if !ok {
				return fmt.Errorf("library: stored attachment blob id has unexpected type")
			}
			blobIDs = append(blobIDs, blobID)
		}
		statements := appendProjectTouch([]sqlite.Statement{{
			SQL: "DELETE FROM saved_prompts WHERE id=?", Args: []any{id},
		}}, current.Scope, current.ProjectID, time.Now().UnixMilli())
		_, err = service.store.Transaction(ctx, statements)
		return err
	})
	if err != nil {
		return err
	}
	service.publish(id, "deleted")
	return service.assets.ReclaimUnreferencedBlobs(ctx, blobIDs)
}

func rewriteSavedPromptTokens(
	tokens []asset.ArchivedPromptToken,
	metadataInputs map[int]asset.AssetMetadataInput,
	savedSlotByArchivedIndex map[int]int,
) []asset.ArchivedPromptToken {
	rewritten := make([]asset.ArchivedPromptToken, 0, len(tokens))
	for _, token := range tokens {
		switch token.Type {
		case asset.ArchivedPromptTokenTypeText:
			rewritten = append(rewritten, asset.NewArchivedTextToken(token.Text))
		case asset.ArchivedPromptTokenTypeRef:
			fallback := strings.TrimSpace(token.FallbackLabel)
			if fallback == "" && token.SlotIndex != nil && *token.SlotIndex >= 0 {
				if metadataInput, ok := metadataInputs[*token.SlotIndex]; ok {
					fallback = stripSavedAttachmentExtension(metadataInput.Name)
				}
			}
			if token.SlotIndex != nil && *token.SlotIndex >= 0 {
				if savedSlotIndex, ok := savedSlotByArchivedIndex[*token.SlotIndex]; ok {
					rewritten = append(rewritten, asset.NewArchivedRefToken(savedSlotIndex, fallback))
					continue
				}
			}
			rewritten = append(rewritten, asset.NewArchivedRefToken(-1, fallback))
		default:
			rewritten = append(rewritten, token)
		}
	}
	return rewritten
}

func stripSavedAttachmentExtension(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return ""
	}
	dot := strings.LastIndex(trimmed, ".")
	if dot <= 0 {
		return trimmed
	}
	if stem := strings.TrimSpace(trimmed[:dot]); stem != "" {
		return stem
	}
	return trimmed
}
