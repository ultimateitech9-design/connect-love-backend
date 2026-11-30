import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { performance } from 'perf_hooks';
import { tap } from 'rxjs/operators';

/** Same JWT strategy/blacklist as before; expose timing, never credentials. */
@Injectable()
export class AdminTimedAuthGuard extends AuthGuard('jwt') {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const start = performance.now();
    try { return await (super.canActivate(context) as Promise<boolean>); }
    finally { context.switchToHttp().getRequest().adminAuthMs = performance.now() - start; }
  }
}

@Injectable()
export class AdminReadTiming implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const start = performance.now();
    const http = context.switchToHttp();
    return next.handle().pipe(tap(() => {
      const response = http.getResponse();
      response.setHeader('Cache-Control', 'private, no-store');
      response.setHeader('Server-Timing', `auth;dur=${Number(http.getRequest().adminAuthMs || 0).toFixed(2)}, app;dur=${(performance.now() - start).toFixed(2)}`);
    }));
  }
}
