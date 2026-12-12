import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveLibsynLink } from "./libsyn.ts";

// Real feed shapes: "Ask a Spaceman!" (60664) serves RSS at its episode pages.
const EPISODE = {
  feedUrl: "https://rss.libsyn.com/shows/60664/destinations/234448.xml",
  linkUrl: "https://askaspaceman.libsyn.com/aas-285-what-if-i-was-in-charge-of-jargon",
  audioUrl: "https://traffic.libsyn.com/secure/askaspaceman/AAS285.mp3?dest-id=234448",
};
const RSS = "application/rss+xml; charset=utf-8";
const HTML = "text/html; charset=UTF-8";

const neverProbe = async (url: string): Promise<string | null> => {
  throw new Error(`unexpected probe of ${url}`);
};

test("drops the episode link when the show's Libsyn site serves RSS", async () => {
  assert.equal(await resolveLibsynLink(EPISODE, async () => RSS), "");
});

test("keeps the episode link when the show's Libsyn site serves a web page", async () => {
  assert.equal(await resolveLibsynLink(EPISODE, async () => HTML), EPISODE.linkUrl);
});

test("asks sites.libsyn.com about the show ID from either feed URL form", async () => {
  const probed: string[] = [];
  const record = async (url: string): Promise<string | null> => {
    probed.push(url);
    return HTML;
  };
  await resolveLibsynLink(EPISODE, record);
  await resolveLibsynLink({ ...EPISODE, feedUrl: "https://feeds.libsyn.com/60664/rss" }, record);
  await resolveLibsynLink({ ...EPISODE, feedUrl: "https://feeds.libsyn.com/60664" }, record);
  assert.deepEqual(probed, Array(3).fill("https://sites.libsyn.com/60664"));
});

test("keeps the episode link when the check fails or has no content type", async () => {
  const fail = async (): Promise<string | null> => {
    throw new Error("domain not allowlisted");
  };
  assert.equal(await resolveLibsynLink(EPISODE, fail), EPISODE.linkUrl);
  assert.equal(await resolveLibsynLink(EPISODE, async () => null), EPISODE.linkUrl);
});

test("keeps links to the podcast's own website without checking", async () => {
  // Naval (166112): the Libsyn site serves RSS, but episodes link to nav.al.
  const linkUrl = "http://nav.al/future";
  assert.equal(await resolveLibsynLink({ ...EPISODE, linkUrl }, neverProbe), linkUrl);
});

test("keeps Libsyn audio links, which are not pages, without checking", async () => {
  const linkUrl = "https://traffic.libsyn.com/secure/thefeed/304_thefeed.mp3";
  assert.equal(await resolveLibsynLink({ ...EPISODE, linkUrl }, neverProbe), linkUrl);
});

test("does not mistake a lookalike host for Libsyn", async () => {
  const linkUrl = "https://notlibsyn.com/episode";
  assert.equal(await resolveLibsynLink({ ...EPISODE, linkUrl }, neverProbe), linkUrl);
});

test("keeps the link when there is no separate audio to fall back to", async () => {
  assert.equal(await resolveLibsynLink({ ...EPISODE, audioUrl: "" }, neverProbe), EPISODE.linkUrl);
  assert.equal(
    await resolveLibsynLink({ ...EPISODE, audioUrl: EPISODE.linkUrl }, neverProbe),
    EPISODE.linkUrl,
  );
});

test("keeps the link when the feed is not a Libsyn feed", async () => {
  const feedUrl = "https://feeds.megaphone.fm/ADL1234567890";
  assert.equal(await resolveLibsynLink({ ...EPISODE, feedUrl }, neverProbe), EPISODE.linkUrl);
});

test("returns an empty link unchanged", async () => {
  assert.equal(await resolveLibsynLink({ ...EPISODE, linkUrl: "" }, neverProbe), "");
});
