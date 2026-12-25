import type { FastifyReply, FastifyRequest } from 'fastify';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function extractOrigin(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  if (headerValue === 'null') return 'null';
  try {
    return new URL(headerValue).origin;
  } catch {
    return 'invalid';
  }
}

export function buildOriginCheckHook(allowedOrigins: string[]) {
  const allowSet = new Set(allowedOrigins.map((o) => o.trim()));

  return async function originCheck(req: FastifyRequest, reply: FastifyReply) {
    if (!STATE_CHANGING_METHODS.has(req.method)) {
      return;
    }

    const originHeader = req.headers.origin;
    const refererHeader = req.headers.referer;

    // If Origin header is present, it must strictly match the allowlist.
    if (originHeader !== undefined) {
      const origin = extractOrigin(Array.isArray(originHeader) ? originHeader[0] : originHeader);
      if (!origin || !allowSet.has(origin)) {
        return reply.code(403).send({
          error: {
            code: 'CSRF_ORIGIN_MISMATCH',
            message: 'Cross-origin state-changing requests are not allowed.',
            requestId: req.id,
          },
        });
      }
      return;
    }

    // Fallback: if Referer is present without Origin, validate its origin too.
    if (refererHeader !== undefined) {
      const refOrigin = extractOrigin(Array.isArray(refererHeader) ? refererHeader[0] : refererHeader);
      if (!refOrigin || !allowSet.has(refOrigin)) {
        return reply.code(403).send({
          error: {
            code: 'CSRF_ORIGIN_MISMATCH',
            message: 'Cross-origin state-changing requests are not allowed.',
            requestId: req.id,
          },
        });
      }
    }
  };
}
