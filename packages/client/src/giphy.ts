// GIPHY links and file names for /gif (no Node.js: the web app uses this too).

/** "Funny Cat GIF by X" → "Funny-Cat-GIF-by-X.gif" */
export const gifName = (title: string, id: string): string => `${title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || `giphy-${id}`}.gif`;

/** The GIPHY id and a file name from a link people copy there, or null. Only GIPHY: over SSH, the server does the download. */
export function parseGiphy(link: string): { id: string; name: string } | null {
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "giphy.com" && !host.endsWith(".giphy.com")) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  let id: string | undefined;
  let slug = "";
  if (parts[0] === "gifs" || parts[0] === "stickers" || parts[0] === "embed") {
    const last = parts.at(-1)!; // funny-cat-JIX9t2j0ZTN9S
    id = last.split("-").at(-1);
    slug = last.split("-").slice(0, -1).join("-");
  } else if (parts[0] === "media") {
    // /media/<id>/giphy.gif or /media/v1.<tracking>/<id>/giphy.gif
    id = parts[1]?.startsWith("v1.") ? parts[2] : parts[1];
  } else if (parts.length === 1) id = parts[0]!.replace(/\.(gif|webp|mp4)$/i, ""); // i.giphy.com/<id>.gif
  if (!id || !/^[A-Za-z0-9]{5,40}$/.test(id)) return null;
  return { id, name: `${slug.replace(/[^\w-]/g, "").slice(0, 60) || `giphy-${id}`}.gif` };
}
