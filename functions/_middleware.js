// Redirect the www host to the apex domain, so every page has one URL.
// Cloudflare Pages serves both custom domains with identical content; without
// this, Google indexes www duplicates and splits impressions and links.
export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (url.hostname === 'www.astraemail.com') {
    url.hostname = 'astraemail.com';
    return Response.redirect(url.toString(), 301);
  }
  return context.next();
}
