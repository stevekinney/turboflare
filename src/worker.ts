interface Environment {
  CACHE: R2Bucket;
  TURBO_TOKEN?: string;
}

const artifactsPath = '/v8/artifacts';
const privateHeaders = { 'cache-control': 'private, no-store' };
const artifactHash = /^[0-9a-f]{1,128}$/i;
const identifier = /^[a-z0-9._~-]{1,128}$/i;
const tokenPattern = /^[a-z0-9._~-]{32,256}$/i;
const metadataHeaders = {
  'x-artifact-duration': 16,
  'x-artifact-tag': 600,
  'x-artifact-sha': 128,
  'x-artifact-dirty-hash': 128,
};
const encoder = new TextEncoder();

function error(status: number, code: string, message: string, headers?: Record<string, string>) {
  return Response.json({ code, message }, { status, headers: { ...privateHeaders, ...headers } });
}

function methodNotAllowed(allow: string) {
  return error(405, 'method_not_allowed', 'Use a supported method for this route.', { allow });
}

function isAuthorized(request: Request, expectedToken: string) {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token || !tokenPattern.test(token) || token.length !== expectedToken.length) return false;
  return crypto.subtle.timingSafeEqual(encoder.encode(token), encoder.encode(expectedToken));
}

function artifactResponse(artifact: R2Object, body: ReadableStream | null = null) {
  const headers = new Headers({
    ...privateHeaders,
    'content-type': 'application/octet-stream',
    'content-length': String(artifact.size),
    'x-content-type-options': 'nosniff',
    'x-artifact-duration': '0',
  });
  for (const name of Object.keys(metadataHeaders)) {
    const value = artifact.customMetadata?.[name];
    if (value !== undefined) headers.set(name, value);
  }
  return new Response(body, { headers });
}

async function storeArtifact(request: Request, bucket: R2Bucket, key: string) {
  const length = request.headers.get('content-length');
  if (length === null) return error(411, 'length_required', 'Send Content-Length with the artifact.');
  if (!/^\d+$/.test(length) || (!request.body && Number(length) !== 0)) {
    return error(400, 'invalid_length', 'Content-Length must match the artifact body.');
  }

  const metadata: Record<string, string> = {};
  for (const [name, maximumLength] of Object.entries(metadataHeaders)) {
    const value = request.headers.get(name);
    if (value === null) continue;
    if (value.length > maximumLength || !/^[\x21-\x7e]+$/.test(value)) {
      return error(400, 'invalid_metadata', `Invalid artifact header ${name}.`);
    }
    metadata[name] = value;
  }
  const duration = metadata['x-artifact-duration'];
  if (duration !== undefined && (!/^\d+$/.test(duration) || !Number.isSafeInteger(Number(duration)))) {
    return error(400, 'invalid_metadata', 'Artifact duration must be a nonnegative integer.');
  }

  // Turborepo sends a known-length body, which R2 can consume without buffering the archive.
  await bucket.put(key, request.body ?? new Uint8Array(), { customMetadata: metadata });
  return Response.json({ urls: [] }, { status: 202, headers: privateHeaders });
}

async function queryArtifacts(request: Request, bucket: R2Bucket, prefix: string) {
  const body = await request.json<{ hashes?: unknown } | null>().catch(() => null);
  const hashes = body?.hashes;
  // Workers Free allows 1,000 subrequests to internal services per invocation.
  if (!Array.isArray(hashes) || hashes.length > 1000 ||
      !hashes.every((hash): hash is string => typeof hash === 'string' && artifactHash.test(hash))) {
    return error(400, 'invalid_hashes', 'Send an array of up to 1,000 hexadecimal artifact hashes.');
  }

  const entries = await Promise.all([...new Set(hashes)].map(async (hash) => {
    const artifact = await bucket.head(`${prefix}${hash.toLowerCase()}`);
    return [hash, artifact && {
      size: artifact.size,
      taskDurationMs: Number(artifact.customMetadata?.['x-artifact-duration'] ?? 0),
      tag: artifact.customMetadata?.['x-artifact-tag'],
      sha: artifact.customMetadata?.['x-artifact-sha'],
      dirtyHash: artifact.customMetadata?.['x-artifact-dirty-hash'],
    }] as const;
  }));
  return Response.json(Object.fromEntries(entries), { headers: privateHeaders });
}

export default {
  async fetch(request: Request, environment: Environment): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    if (pathname === '/') {
      if (method !== 'GET') return methodNotAllowed('GET');
      return Response.json({ service: 'turboflare' }, { headers: privateHeaders });
    }
    if (pathname !== artifactsPath && !pathname.startsWith(`${artifactsPath}/`)) {
      return error(404, 'not_found', 'Unknown route.');
    }

    const token = environment.TURBO_TOKEN;
    if (!token || !tokenPattern.test(token)) {
      return error(503, 'cache_not_configured', 'Set a valid TURBO_TOKEN Worker secret.');
    }
    if (!isAuthorized(request, token)) {
      return error(401, 'unauthorized', 'A valid cache token is required.', { 'www-authenticate': 'Bearer' });
    }
    if (pathname === `${artifactsPath}/status`) {
      if (method !== 'GET') return methodNotAllowed('GET');
      return Response.json({ status: 'enabled' }, { headers: privateHeaders });
    }

    // Turborepo uses this header to decide whether to keep bearer auth on the follow-up request.
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...privateHeaders, 'access-control-allow-headers': 'Authorization' },
      });
    }
    if (pathname === `${artifactsPath}/events`) {
      if (method !== 'POST') return methodNotAllowed('POST, OPTIONS');
      return new Response(null, { status: 200, headers: privateHeaders });
    }

    const teamId = url.searchParams.get('teamId');
    const slug = url.searchParams.get('slug');
    const scope = teamId ?? slug;
    if (scope !== null && !identifier.test(scope)) {
      return error(400, 'invalid_namespace', 'Use a valid team ID or slug.');
    }
    const prefix = scope === null ? 'artifacts/default/' :
      `artifacts/${teamId === null ? 'slug' : 'team'}/${scope}/`;
    const bucket = environment.CACHE;

    if (pathname === artifactsPath) {
      if (method !== 'POST') return methodNotAllowed('POST, OPTIONS');
      return queryArtifacts(request, bucket, prefix);
    }

    const hash = pathname.slice(artifactsPath.length + 1);
    if (!artifactHash.test(hash)) return error(400, 'invalid_hash', 'Use a hexadecimal artifact hash.');
    const key = `${prefix}${hash.toLowerCase()}`;

    switch (method) {
      case 'PUT':
        return storeArtifact(request, bucket, key);
      case 'HEAD': {
        const artifact = await bucket.head(key);
        return artifact ? artifactResponse(artifact) : new Response(null, { status: 404, headers: privateHeaders });
      }
      case 'GET': {
        const artifact = await bucket.get(key);
        return artifact ? artifactResponse(artifact, artifact.body) : error(404, 'not_found', 'Artifact missing.');
      }
      default:
        return methodNotAllowed('GET, HEAD, PUT, OPTIONS');
    }
  },
} satisfies ExportedHandler<Environment>;
