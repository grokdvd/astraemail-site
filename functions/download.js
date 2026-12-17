// GET /download - hands the Android build to the visitor.
// The APK lives in the GitHub release for this repo; this keeps the download URL
// on our own host so the API host never has to be crawled.

const DEFAULT_APK = 'https://github.com/grokdvd/astraemail-site/releases/latest/download/AstraEmail.apk';

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  const target = (env && typeof env.APK_DOWNLOAD_URL === 'string' && env.APK_DOWNLOAD_URL.trim()) || DEFAULT_APK;
  return new Response(null, {
    status: 302,
    headers: {
      location: target,
      'cache-control': 'public, max-age=300',
      'x-robots-tag': 'noindex'
    }
  });
}
