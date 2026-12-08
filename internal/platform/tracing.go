package platform

import (
	"context"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

type Tracer struct {
	module string
	tracer trace.Tracer
}

func NewTracer(module string) *Tracer {
	return &Tracer{module: module, tracer: otel.Tracer("kurobako/" + module)}
}

func (tracer *Tracer) Start(ctx context.Context, phase string) (context.Context, func(error)) {
	ctx, span := tracer.tracer.Start(ctx, phase, trace.WithAttributes(
		attribute.String("kurobako.module", tracer.module),
		attribute.String("kurobako.phase", phase),
	))
	started := time.Now()

	return ctx, func(err error) {
		result := "success"
		if err != nil {
			result = "error"
			span.RecordError(err)
			span.SetStatus(codes.Error, err.Error())
		} else {
			span.SetStatus(codes.Ok, "")
		}
		span.SetAttributes(
			attribute.String("kurobako.result", result),
			attribute.Int64("kurobako.duration_ms", time.Since(started).Milliseconds()),
		)
		span.End()
	}
}
