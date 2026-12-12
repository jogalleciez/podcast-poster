import { useEffect, useRef, useState, type ReactElement, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  addWebViewModeListener,
  context,
  exitExpandedMode,
  getWebViewMode,
  navigateTo,
  removeWebViewModeListener,
  requestExpandedMode,
} from "@devvit/web/client";
import {
  ApiEndpoint,
  formatDuration,
  type ClientErrorReport,
  type DisplaySettings,
  type EpisodeData,
  type PostDataResponse,
} from "../shared/api.ts";

function reportClientError(r: Partial<ClientErrorReport> & { message: string }): void {
  try {
    fetch(ApiEndpoint.LogClientError, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...r, userAgent: navigator.userAgent }),
      keepalive: true,
    }).catch(() => {});
  } catch {}
}


function formatSoundbiteTime(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function safeUrl(url: string): string {
  return url.startsWith("http://") ? "https://" + url.slice(7) : url;
}

// Reddit's Android app closes expanded mode when a link opens from it, and
// creates a fresh inline WebView behind the in-app browser. That WebView is
// covered mid-load and never resumes, so the post is blank on return. Links
// opened from the inline view come back fine, so on Android we exit expanded
// mode first and let the new inline page open the link once it has settled.
const isAndroid = context.client?.name === "ANDROID";
const PENDING_LINK_KEY = "pp_pending_link:" + context.postId;
const PENDING_LINK_TTL_MS = 10_000;
const INLINE_SETTLE_MS = 600;
const HANDOFF_TIMEOUT_MS = 2_000;

/** Removes and returns the pending link, so only one page can open it. */
function takePendingLink(): string | null {
  try {
    const raw = localStorage.getItem(PENDING_LINK_KEY);
    if (!raw) return null;
    localStorage.removeItem(PENDING_LINK_KEY);
    const { url, ts } = JSON.parse(raw) as { url: string; ts: number };
    return Date.now() - ts < PENDING_LINK_TTL_MS ? url : null;
  } catch {
    return null;
  }
}

/** Returns false when the link should be opened directly instead. */
function handOffLinkToInline(url: string, event: MouseEvent): boolean {
  if (!isAndroid || getWebViewMode() !== "expanded") return false;
  try {
    localStorage.setItem(PENDING_LINK_KEY, JSON.stringify({ url, ts: Date.now() }));
    exitExpandedMode(event);
  } catch {
    takePendingLink();
    return false;
  }
  // Still on screen means the exit didn't happen, so don't lose the tap.
  setTimeout(() => {
    if (document.visibilityState !== "visible") return;
    const pending = takePendingLink();
    if (pending) navigateTo(pending);
  }, HANDOFF_TIMEOUT_MS);
  return true;
}

function navigateToNewTab(url: string, mobileFallbackUrl?: string, event?: MouseEvent): void {
  const safe = safeUrl(url);
  if (event && handOffLinkToInline(safe, event)) return;
  try {
    if (context.client != null) {
      try {
        navigateTo(safe);
      } catch {
        if (mobileFallbackUrl) navigateTo(safeUrl(mobileFallbackUrl));
      }
      return;
    }
    const win = window.open(safe, "_blank", "noopener,noreferrer");
    if (!win) navigateTo(safe);
  } catch (err) {
    reportClientError({
      context: "navigateToNewTab",
      message: String((err as Error)?.message ?? err),
      stack: (err as Error)?.stack,
      source: safe,
    });
  }
}

function LinkButton({ href, mobileFallbackHref, asButton = false, className, style, children }: {
  href: string;
  mobileFallbackHref?: string;
  asButton?: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}): ReactElement {
  const safe = safeUrl(href);
  const isMailto = href.startsWith("mailto:");
  if (isMobile) {
    if (isMailto) {
      return <span className={className} style={style}>{children}</span>;
    }
    const open = (e?: ReactMouseEvent): void => navigateToNewTab(href, mobileFallbackHref, e?.nativeEvent);
    if (asButton) {
      return (
        <button className={className} style={style} onClick={open}>
          {children}
        </button>
      );
    }
    // Text links can't be <button>: browsers lay buttons out as an atomic
    // inline-block even with display:inline, so a wrapped link centers its text
    // and drops its list bullet to the last line. A span flows like real text.
    return (
      <span
        role="link"
        tabIndex={0}
        className={className}
        style={style}
        onClick={open}
        onKeyDown={(e: ReactKeyboardEvent) => {
          if (e.key === "Enter") open();
        }}
      >
        {children}
      </span>
    );
  }
  if (isMailto) {
    return (
      <a
        href={safe}
        className={className}
        style={style}
        onClick={(e: ReactMouseEvent) => {
          e.preventDefault();
          try { navigateTo(safe); } catch {}
        }}
      >
        {children}
      </a>
    );
  }
  return (
    <a
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      style={style}
      onClick={(e: ReactMouseEvent) => {
        e.preventDefault();
        navigateToNewTab(href, mobileFallbackHref);
      }}
    >
      {children}
    </a>
  );
}

function CopyableEmail({ email }: { email: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  function handleCopy(): void {
    navigator.clipboard.writeText(email).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  }
  return (
    <>
      <span className="author-email" onClick={handleCopy}>{email}</span>
      <button className="copy-btn" onClick={handleCopy} aria-label={copied ? "Email copied" : "Copy email"}>
        <span aria-hidden="true">{copied ? "✅" : "📋"}</span>
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
    </>
  );
}

type FetchState =
  | { kind: "loading" }
  | { kind: "ready"; episode: EpisodeData; display: DisplaySettings }
  | { kind: "missing" }
  | { kind: "error"; message: string };

const BOT_REQUEST_SUBJECT = encodeURIComponent("Thought this might be handy");
const BOT_REQUEST_MESSAGE = encodeURIComponent(
  "Hey mods!\n\n" +
    "One of my favorite things about podcast subreddits is having a place to discuss the latest episodes and dig into the details. " +
    "I came across a free Devvit app called Pod Poster that automatically creates a post whenever a new episode drops — " +
    "it can help create discussion posts automatically and offload moderator or individual posting responsibilities.\n\n" +
    "Check it out here: https://developers.reddit.com/apps/podcast-poster\n\n" +
    "Please consider adding it!",
);
const BOT_REQUEST_URL = `https://www.reddit.com/message/compose?to=r/&subject=${BOT_REQUEST_SUBJECT}&message=${BOT_REQUEST_MESSAGE}`;
const APP_URL = "https://developers.reddit.com/apps/podcast-poster";

const isMobile = context.client != null;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);

const CACHE_KEY = "pp_post_data:" + context.postId;

function readCache(): Extract<FetchState, { kind: "ready" }> | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as PostDataResponse;
    if ("error" in data || !("episode" in data)) return null;
    return { kind: "ready", episode: data.episode, display: data.display };
  } catch {
    return null;
  }
}

function writeCache(data: PostDataResponse): void {
  try {
    if (!("error" in data)) localStorage.setItem(CACHE_KEY, JSON.stringify(data));
  } catch {}
}

export function App(): ReactElement {
  const [state, setState] = useState<FetchState>(() => readCache() ?? { kind: "loading" });
  const [activeTab, setActiveTab] = useState<"episode" | "show" | "details">("episode");
  const [webViewMode, setWebViewMode] = useState(getWebViewMode);
  const [pendingExpand, setPendingExpand] = useState(false);
  const [hasOverflow, setHasOverflow] = useState(false);
  const isExpanded = pendingExpand || webViewMode === "expanded";

  useEffect(() => {
    const root = document.getElementById("root");
    if (!root) return;
    const measure = (): void => {
      setHasOverflow(root.scrollHeight > root.clientHeight + 4);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    Array.from(root.children).forEach(c => ro.observe(c));
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [state.kind, activeTab]);

  const handleExpand = (e: ReactMouseEvent): void => {
    setPendingExpand(true);
    try {
      requestExpandedMode(e.nativeEvent, isMobile ? "mobile" : "desktop");
    } catch (err) {
      setPendingExpand(false);
      reportClientError({
        context: "expand-button",
        message: String((err as Error)?.message ?? err),
        stack: (err as Error)?.stack,
      });
      setWebViewMode(getWebViewMode());
    }
  };

  // Devvit fires this listener AFTER updating its internal mode state, so the
  // callback's `mode` argument is authoritative. Replaces the deprecated focus
  // event, which is unreliable on desktop web (iframe focus doesn't propagate).
  useEffect(() => {
    const onModeChange = (mode: "inline" | "expanded"): void => {
      reportClientError({ context: "mode-change", message: `${mode} bootMode=${getWebViewMode()} postId=${context.postId}` });
      setWebViewMode(mode);
      if (mode !== "expanded") setPendingExpand(false);
    };
    addWebViewModeListener(onModeChange);
    return () => removeWebViewModeListener(onModeChange);
  }, []);

  // Enable scroll only in expanded mode; inline stays clipped on all platforms.
  useEffect(() => {
    document.documentElement.classList.toggle("pp-expanded", isExpanded);
    document.body.classList.toggle("pp-expanded", isExpanded);
  }, [isExpanded]);

  // Inline side of handOffLinkToInline: open a link tapped in expanded mode.
  useEffect(() => {
    if (!isAndroid || getWebViewMode() !== "inline") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      timer = setTimeout(() => {
        const url = takePendingLink();
        if (!url) return;
        navigateTo(url);
      }, INLINE_SETTLE_MS);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, []);

  useEffect(() => {
    if (state.kind !== "ready") return;
    const root = document.documentElement;
    const { accentColor, fontFamily } = state.display;
    if (accentColor) {
      root.style.setProperty("--pp-link", accentColor);
      root.style.setProperty("--pp-button-bg", accentColor);
    }
    if (fontFamily) {
      root.style.setProperty("--pp-font-family", fontFamily);
    }
  }, [state]);

  useEffect(() => {
    const onError = (e: ErrorEvent) => reportClientError({
      context: "onerror",
      message: e.message,
      source: e.filename,
      lineno: e.lineno,
      colno: e.colno,
      stack: e.error?.stack,
    });
    const onRejection = (e: PromiseRejectionEvent) => {
      const reason = e.reason as { message?: string; stack?: string } | undefined;
      reportClientError({
        context: "unhandledrejection",
        message: String(reason?.message ?? e.reason),
        stack: reason?.stack,
      });
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const resp = await fetch(ApiEndpoint.PostData);
        if (resp.status === 404) {
          if (!cancelled) setState(prev => prev.kind === "ready" ? prev : { kind: "missing" });
          return;
        }
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = (await resp.json()) as PostDataResponse;
        if (cancelled) return;
        if ("error" in data) setState(prev => prev.kind === "ready" ? prev : { kind: "missing" });
        else {
          writeCache(data);
          setState({ kind: "ready", episode: data.episode, display: data.display });
        }
      } catch (e) {
        if (cancelled) return;
        const message = e instanceof Error ? e.message : String(e);
        reportClientError({ context: "post-data-fetch", message, stack: (e instanceof Error ? e.stack : undefined) });
        setState(prev => prev.kind === "ready" ? prev : { kind: "error", message });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const wasReadyRef = useRef(false);
  useEffect(() => {
    if (state.kind === "ready") {
      wasReadyRef.current = true;
    } else if (wasReadyRef.current) {
      // State regressed from "ready" — log so we can see it in the error log.
      reportClientError({
        context: "state-regression",
        message: `ready → ${state.kind}${"message" in state ? ": " + state.message : ""}`,
      });
    }
  }, [state]);

  if (state.kind === "loading") {
    return <div className="status">Loading episode…</div>;
  }
  if (state.kind === "missing") {
    return <div className="status">Episode data unavailable.</div>;
  }
  if (state.kind === "error") {
    return <div className="status">Couldn't load episode: {state.message}</div>;
  }

  const { episode, display } = state;
  const markdownComponents: Components = {
    a: ({ href, children }: { href?: string; children?: ReactNode }) => {
      if (!href || (!href.startsWith("http://") && !href.startsWith("https://"))) {
        return <>{children}</>;
      }
      return (
        <LinkButton className="footer-link" href={href}>
          {children}
        </LinkButton>
      );
    },
  };

  const listenUrl = episode.postLinkUrl || episode.linkUrl || episode.audioUrl;
  const atTop = display.listenButtonPosition === "top";

  // On iOS, try the podcast:// scheme to open the user's default podcast app.
  // Android does not handle this scheme and shows ERR_UNKNOWN_URL_SCHEME instead.
  // Strip http(s):// and prepend podcast:// — the iOS-standard format for feed deep links.
  // Falls back to listenUrl if feedUrl is absent (old posts) or the scheme is rejected.
  const podcastSchemeUrl = episode.feedUrl
    ? "podcast://" + episode.feedUrl.replace(/^https?:\/\//, "")
    : null;

  const listenButton = listenUrl ? (
    <LinkButton
      asButton
      className="listen-button"
      style={{ textDecoration: "none" }}
      href={isIOS && podcastSchemeUrl ? podcastSchemeUrl : listenUrl}
      mobileFallbackHref={isIOS && podcastSchemeUrl ? listenUrl : undefined}
    >
      Listen to this episode
    </LinkButton>
  ) : null;

  return (
    <article className="episode">
      {!isExpanded && (
        <button
          className="expand-button"
          onClick={handleExpand}
          title="Expand post"
          aria-label="Expand post"
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10 2h4v4M6 14H2v-4M14 2L9.5 6.5M2 14l4.5-4.5" />
          </svg>
        </button>
      )}
      <header className="episode-header">
        <p className="podcast-name">{episode.podcastTitle}</p>
        {episode.podcastTagline && (
          <p className="tagline">{episode.podcastTagline}</p>
        )}
        <h1 className="episode-title">{episode.episodeTitle}</h1>
      </header>
      {(() => {
        const showShowTab = !!episode.podcastDescription;
        const current = showShowTab ? activeTab : activeTab === "show" ? "episode" : activeTab;
        const body =
          current === "show" ? episode.podcastDescription : episode.description;
        return (
          <div className="tabs-container">
            <div className="tab-bar" role="tablist">
              <button
                className="tab-button"
                role="tab"
                aria-selected={current === "episode"}
                onClick={() => setActiveTab("episode")}
              >
                Episode
              </button>
              {showShowTab && (
                <button
                  className="tab-button"
                  role="tab"
                  aria-selected={current === "show"}
                  onClick={() => setActiveTab("show")}
                >
                  Show
                </button>
              )}
              <button
                className="tab-button"
                role="tab"
                aria-selected={current === "details"}
                onClick={() => setActiveTab("details")}
              >
                Details
              </button>
            </div>
            {atTop && listenButton}
            <div className="tab-panel" role="tabpanel">
              {current === "details" ? (
                <dl className="details-list">
                  {episode.pubDate && (<>
                    <dt>Published</dt>
                    <dd>{new Date(episode.pubDate).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}</dd>
                  </>)}
                  {episode.durationSecs != null && (<>
                    <dt>Duration</dt>
                    <dd>{formatDuration(episode.durationSecs)}</dd>
                  </>)}
                  {episode.seasonNumber != null && (<>
                    <dt>Season</dt>
                    <dd>{episode.seasonName ? `${episode.seasonNumber} — ${episode.seasonName}` : String(episode.seasonNumber)}</dd>
                  </>)}
                  {(episode.episodeDisplay != null || episode.episodeNumber != null) && (<>
                    <dt>Episode</dt>
                    <dd>{episode.episodeDisplay ?? episode.episodeNumber}</dd>
                  </>)}
                  {episode.explicit != null && (<>
                    <dt>Explicit</dt>
                    <dd>{episode.explicit ? "🤬" : "😇"}</dd>
                  </>)}
                  {episode.episodeAuthor && (<>
                    <dt>Author</dt>
                    <dd>{episode.episodeAuthor}</dd>
                  </>)}
                  {episode.authorEmail && (<>
                    <dt>Email</dt>
                    <dd><CopyableEmail email={episode.authorEmail} /></dd>
                  </>)}
                  {episode.people && episode.people.length > 0 && (<>
                    <dt>People</dt>
                    <dd>{episode.people.map((p, i) => (
                      <span key={i}>
                        {i > 0 && ", "}
                        {p.href
                          ? <LinkButton className="footer-link" href={p.href!}>{p.name}</LinkButton>
                          : p.name}
                        {p.role && ` (${p.role})`}
                      </span>
                    ))}</dd>
                  </>)}
                  {episode.transcriptUrl && (<>
                    <dt>Transcript</dt>
                    <dd><LinkButton className="footer-link" href={episode.transcriptUrl!}>Transcript</LinkButton></dd>
                  </>)}
                  {episode.chaptersUrl && (<>
                    <dt>Chapters</dt>
                    <dd><LinkButton className="footer-link" href={episode.chaptersUrl!}>View chapters</LinkButton></dd>
                  </>)}
                  {episode.episodeType && episode.episodeType !== "full" && (<>
                    <dt>Type</dt>
                    <dd style={{ textTransform: "capitalize" }}>{episode.episodeType}</dd>
                  </>)}
                  {episode.keywords && episode.keywords.length > 0 && (<>
                    <dt>Keywords</dt>
                    <dd>{episode.keywords.join(", ")}</dd>
                  </>)}
                </dl>
              ) : (
                <>
                  {current === "episode" && episode.episodeSubtitle && (
                    <p className="episode-subtitle">{episode.episodeSubtitle}</p>
                  )}
                  <Markdown components={markdownComponents} remarkPlugins={[remarkGfm]}>{body}</Markdown>
                  {current === "episode" && episode.soundbites && episode.soundbites.length > 0 && (
                    <div className="soundbites">
                      <h2 className="soundbites-heading">Key Moments</h2>
                      <ul className="soundbites-list">
                        {episode.soundbites.map((sb, i) => (
                          <li key={i}>
                            <span className="soundbite-time">{formatSoundbiteTime(sb.startTimeSecs)}</span>
                            {sb.title && <span className="soundbite-title"> — {sb.title}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {current === "episode" && episode.fundingLinks && episode.fundingLinks.length > 0 && (
                    <div className="funding">
                      {episode.fundingLinks.map((f, i) => (
                        <LinkButton key={i} className="footer-link" href={f.url}>
                          {f.label}
                        </LinkButton>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        );
      })()}
      {!atTop && listenButton}
      <p className="footer">
        This is a bot that posts new episodes automatically.{" "}
        <LinkButton className="footer-link" href={APP_URL}>
          Add this to your subreddit
        </LinkButton>{" "}
        or{" "}
        <LinkButton className="footer-link" href={BOT_REQUEST_URL}>
          request mods use it
        </LinkButton>
        .
      </p>
      {!isExpanded && hasOverflow && (
        <div className="overflow-fade" aria-hidden="true" />
      )}
      {!isExpanded && hasOverflow && (
        <button
          className="expand-hint"
          onClick={handleExpand}
          aria-label="Expand post for full content"
        >
          <span className="expand-hint-icon">
            <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 2h4v4M6 14H2v-4M14 2L9.5 6.5M2 14l4.5-4.5" />
            </svg>
          </span>
        </button>
      )}
    </article>
  );
}
