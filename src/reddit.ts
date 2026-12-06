import { PlatformMetadata, Post } from "./linkSocialPostsToArticles";

const SUBREDDITS = [
  "slovenia",
  "slovenijafire",
  "ljubljana",
  "podlipo",
  "slovenskikoticek",
  "slovenija",
];

// Reddit's anonymous .json and .rss endpoints are blocked for automated clients.
// Posts are read from the official OAuth API when REDDIT_CLIENT_ID/REDDIT_CLIENT_SECRET are set,
// and otherwise from Arctic Shift (https://github.com/ArthurHeitmann/arctic_shift), a public
// archive that ingests new Reddit posts within seconds and serves them in Reddit's own format.
const TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
const REDDIT_LISTING_URL = `https://oauth.reddit.com/r/${SUBREDDITS.join("+")}/new?limit=100&raw_json=1`;
// Arctic Shift has no multireddits, so each subreddit is fetched separately, one at a time
const ARCTIC_SHIFT_URL = (subreddit: string) =>
  `https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=${subreddit}&sort=desc&limit=100`;
const ARCTIC_SHIFT_DELAY_MS = 1000;

// Reddit asks API clients for a unique, descriptive User-Agent: <platform>:<app id>:<version>
const USER_AGENT =
  "cloudflare-workers:vidik-augment-cron:v1.0 (+https://vidik.si)";

export interface RedditCredentials {
  REDDIT_CLIENT_ID?: string;
  REDDIT_CLIENT_SECRET?: string;
}

// The fields used from a post, shared by Reddit's API and Arctic Shift
interface RedditPostData {
  title: string;
  subreddit: string;
  permalink: string; // relative, e.g. /r/slovenia/comments/abc/title/
  url: string; // where the post points to (the permalink for self posts)
  selftext: string; // markdown body
  created_utc: number;
  author: string;
}

interface RedditListing {
  data: { children: { kind: string; data: RedditPostData }[] };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * Decodes HTML entities (&amp;, &quot;, &#39;, &#x27;, ...)
 */
function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (_, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower.startsWith("#x"))
        return String.fromCodePoint(parseInt(lower.slice(2), 16));
      if (lower.startsWith("#"))
        return String.fromCodePoint(Number(lower.slice(1)));
      return NAMED_ENTITIES[lower];
    },
  );
}

/**
 * Extracts all URLs from text using a comprehensive regex pattern
 */
function extractUrlsFromText(text: string): string[] {
  if (!text) return [];

  // Regex pattern to match URLs including http(s), www, and other common URL formats
  const urlPattern =
    /(https?:\/\/(?:www\.)?[-a-zA-Z0-9@:%._\+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b(?:[-a-zA-Z0-9()@:%_\+.~#?&/=]*)|www\.[-a-zA-Z0-9@:%._\+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b(?:[-a-zA-Z0-9()@:%_\+.~#?&/=]*))/gi;

  const matches = text.match(urlPattern);
  return matches ? [...new Set(matches)] : [];
}

/**
 * Extracts links from the markdown body of a post: [text](url) targets and any plain-text URLs
 */
function extractUrlsFromMarkdown(markdown: string): string[] {
  const text = decodeEntities(markdown);
  const linkPattern = /\]\((https?:\/\/[^)\s]+)\)/g;
  const targets = [...text.matchAll(linkPattern)].map((m) => m[1]);
  return [...targets, ...extractUrlsFromText(text.replace(linkPattern, "] "))];
}

/**
 * Extracts links from a Reddit post from multiple sources
 */
function extractLinksFromPost(post: RedditPostData): Post {
  const postedAt = new Date(post.created_utc * 1000);
  const platformMetadata: PlatformMetadata = {
    title: post.title,
    subreddit: post.subreddit.toLowerCase(),
    postedDate: postedAt,
    author: post.author,
  };

  const urls: string[] = [];

  // Extract from title
  urls.push(...extractUrlsFromText(post.title));

  // Extract from description/selftext
  urls.push(...extractUrlsFromMarkdown(post.selftext ?? ""));

  // Extract the post URL if it's not a Reddit self-post and not already captured
  if (post.url && !post.url.includes("reddit.com")) {
    urls.push(post.url);
  }

  // Normalize URLs by removing trailing slashes and deduplicate
  const normalizedUrls = new Set(urls.map((url) => url.replace(/\/$/, "")));
  const normalizedLinks = Array.from(normalizedUrls).filter(
    (url) =>
      url.startsWith("http") &&
      !url.includes("reddit.com") &&
      !url.startsWith("https://i.redd.it") &&
      !url.startsWith("https://v.redd.it") &&
      !url.startsWith("https://youtube.com") &&
      !url.startsWith("https://www.youtube.com") &&
      !url.startsWith("https://youtu.be") &&
      !url.startsWith("https://x.com"),
  );

  return {
    url: `https://www.reddit.com${post.permalink}`,
    platform: "reddit" as const,
    postedAt,
    platformMetadata,
    links: normalizedLinks,
  };
}

/**
 * Gets an app-only OAuth token (valid for 24h; one is requested per cron run)
 */
async function getAccessToken(clientId: string, clientSecret: string) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: "grant_type=client_credentials",
  });

  if (!response.ok) {
    throw new Error(
      `Failed to get Reddit access token: ${response.status} ${response.statusText} ${await response.text()}`,
    );
  }

  const { access_token } = (await response.json()) as {
    access_token?: string;
  };
  if (!access_token)
    throw new Error("Reddit token response had no access_token");
  return access_token;
}

async function fetchFromRedditApi(
  clientId: string,
  clientSecret: string,
): Promise<RedditPostData[]> {
  const token = await getAccessToken(clientId, clientSecret);
  const response = await fetch(REDDIT_LISTING_URL, {
    headers: { Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT },
  });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch Reddit posts: ${response.status} ${response.statusText}`,
    );
  }
  const listing: RedditListing = await response.json();
  return listing.data.children
    .filter((child) => child.kind === "t3")
    .map((child) => child.data);
}

async function fetchFromArcticShift(): Promise<RedditPostData[]> {
  const posts: RedditPostData[] = [];
  for (const [i, subreddit] of SUBREDDITS.entries()) {
    if (i > 0)
      await new Promise((resolve) =>
        setTimeout(resolve, ARCTIC_SHIFT_DELAY_MS),
      );
    try {
      const response = await fetch(ARCTIC_SHIFT_URL(subreddit), {
        headers: { "User-Agent": USER_AGENT },
      });
      const body = (await response.json()) as {
        data: RedditPostData[] | null;
        error?: string;
      };
      if (!response.ok || !body.data) {
        throw new Error(`${response.status} ${body.error ?? ""}`);
      }
      posts.push(...body.data);
    } catch (error) {
      // A failing subreddit shouldn't drop the others
      console.error(
        `❌ Failed to fetch r/${subreddit} from Arctic Shift: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
  return posts;
}

async function fetchRedditPosts(
  credentials: RedditCredentials,
): Promise<RedditPostData[]> {
  const { REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET } = credentials;
  if (REDDIT_CLIENT_ID && REDDIT_CLIENT_SECRET) {
    try {
      const posts = await fetchFromRedditApi(
        REDDIT_CLIENT_ID,
        REDDIT_CLIENT_SECRET,
      );
      console.log(`Fetched ${posts.length} posts from the Reddit API`);
      return posts;
    } catch (error) {
      console.error(
        `❌ ${error instanceof Error ? error.message : error}; falling back to Arctic Shift`,
      );
    }
  }

  const posts = await fetchFromArcticShift();
  console.log(`Fetched ${posts.length} posts from Arctic Shift`);
  return posts;
}

export async function linkRedditPosts(
  credentials: RedditCredentials,
): Promise<Post[]> {
  const allPosts = (await fetchRedditPosts(credentials)).map(
    extractLinksFromPost,
  );

  const redditPosts = Array.from(
    new Map(allPosts.map((post) => [post.url, post])).values(),
  ).filter((post) => post.links.length > 0);

  console.log(`Extracted ${allPosts.length} total posts from Reddit`);
  console.log(
    `Extracted ${redditPosts.length} unique posts with links from Reddit`,
  );
  return redditPosts;
}
