import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Request, Response } from 'express';
import { Observable } from 'rxjs';
import { extractContext } from '../telemetry.js';

/**
 * A server span per request, continuing the caller's trace when it sends a
 * traceparent header. The handler runs inside the span, so the events it
 * writes to the outbox belong to the same trace.
 */
@Injectable()
export class TracingInterceptor implements NestInterceptor {
  constructor(private readonly service: string) {}

  intercept(execution: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (execution.getType() !== 'http') return next.handle();
    const req = execution.switchToHttp().getRequest<Request>();
    const res = execution.switchToHttp().getResponse<Response>();
    const route = `${req.method} ${req.route?.path ?? req.path}`;

    const span = trace.getTracer(this.service).startSpan(
      route,
      {
        kind: SpanKind.SERVER,
        attributes: {
          'http.request.method': req.method,
          'http.route': req.route?.path,
          'url.path': req.path,
        },
      },
      extractContext(req.headers as Record<string, unknown>),
    );
    const active = trace.setSpan(context.active(), span);

    return new Observable((subscriber) =>
      context.with(active, () =>
        next.handle().subscribe({
          next: (value) => subscriber.next(value),
          error: (error: Error) => {
            span.recordException(error);
            span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
            span.end();
            subscriber.error(error);
          },
          complete: () => {
            span.setAttribute('http.response.status_code', res.statusCode);
            span.end();
            subscriber.complete();
          },
        }),
      ),
    );
  }
}
