// Libsyn's per-episode <link> ({show}.libsyn.com/{slug}) is normally a web page,
// but shows whose Libsyn website is effectively turned off serve raw RSS there
// instead. Nothing in the feed says which shows those are.
//
// {show}.libsyn.com can't be fetched to find out, since the Devvit HTTP
// allowlist only takes exact hostnames. `sites.libsyn.com/{showId}` is one host
// for every show and answers with the same content type, so ask that instead.

type LinkFields = { feedUrl?: string; linkUrl: string; audioUrl: string };

/** Show ID from `rss.libsyn.com/shows/{id}/...` or `feeds.libsyn.com/{id}[/...]`. */
const LIBSYN_FEED = /^https?:\/\/(?:rss\.libsyn\.com\/shows|feeds\.libsyn\.com)\/(\d+)(?:[/?#]|$)/i;

/** Libsyn hosts that serve media rather than episode pages. */
const LIBSYN_MEDIA_HOSTS = new Set(["traffic.libsyn.com", "content.libsyn.com", "static.libsyn.com"]);

function isLibsynPage(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname.endsWith(".libsyn.com") && !LIBSYN_MEDIA_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

/**
 * Returns the episode's link, or `""` when it would open raw RSS, so callers
 * fall back to the audio. Keeps the link whenever that can't be established.
 */
export async function resolveLibsynLink(
  { feedUrl, linkUrl, audioUrl }: LinkFields,
  fetchContentType: (url: string) => Promise<string | null>,
): Promise<string> {
  const showId = LIBSYN_FEED.exec(feedUrl ?? "")?.[1];
  if (!showId || !isLibsynPage(linkUrl)) return linkUrl;
  if (!audioUrl || audioUrl === linkUrl) return linkUrl;
  try {
    const contentType = await fetchContentType(`https://sites.libsyn.com/${showId}`);
    return contentType && /^application\/(?:rss\+)?xml|^text\/xml/i.test(contentType) ? "" : linkUrl;
  } catch (e) {
    console.warn(`Libsyn page check failed for show ${showId}; keeping the episode link:`, e instanceof Error ? e.message : e);
    return linkUrl;
  }
}
