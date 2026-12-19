// What admins set in the chat (/settings): kept in the database, secrets encrypted with ENCRYPTION_KEY. A change works at once.
import { serverSettings, type ServerSetting, type SettingName } from "@devx/protocol";
import type { ServerConfig } from "./config.js";
import { decrypt, encrypt } from "./key.js";
import type { Store } from "./store.js";

type Live = Pick<ServerConfig, "publicUrl" | "maxUploadBytes" | "fileRetentionDays" | "giphyApiKey" | "oidc" | "defaultLogin">;

const MB = 1024 * 1024;

const bad = (message: string): never => {
  throw new Error(message);
};
const address = (v: string): string => {
  const url = URL.canParse(v) ? new URL(v) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) bad("An address, like https://example.com");
  return url!.href.replace(/\/+$/, "");
};
const whole = (v: string, min: number, max: number, unit: string): string => {
  const n = Number(v.replace(/\s*(mb|days?)$/i, ""));
  return Number.isInteger(n) && n >= min && n <= max ? String(n) : bad(`A whole number of ${unit}, ${min} to ${max}`);
};
const yesNo = (v: string): string => (/^(yes|y|true|1|on)$/i.test(v) ? "yes" : /^(no|n|false|0|off)$/i.test(v) ? "no" : bad("yes or no"));

/** Checks what was typed, and returns what to keep. */
const PARSE: Record<SettingName, (v: string) => string> = {
  "public-url": address,
  login: (v) => (/^(sso|password)$/i.test(v) ? v.toLowerCase() : bad("sso or password")),
  "upload-limit": (v) => whole(v, 1, 10_000, "MB"),
  "keep-files": (v) => (/^(forever|0)$/i.test(v) ? "forever" : whole(v, 1, 36_500, "days, or: forever")),
  "giphy-key": (v) => v,
  "sso-issuer": address,
  "sso-client-id": (v) => v,
  "sso-client-secret": (v) => v,
  "sso-username-claim": (v) => v,
  "sso-new-accounts": yesNo,
};

export class Settings {
  private readonly base: Live;

  /** Keeps `live` up to date: everything reads its settings there, when it needs them. */
  constructor(
    private readonly store: Store,
    private readonly key: Buffer,
    private readonly live: Live,
    private readonly changed: () => void,
  ) {
    const { publicUrl, maxUploadBytes, fileRetentionDays, giphyApiKey, oidc, defaultLogin } = live;
    this.base = { publicUrl, maxUploadBytes, fileRetentionDays, giphyApiKey, oidc, defaultLogin };
    this.apply();
  }

  private get(name: SettingName): string | null {
    const raw = this.store.getSetting(name);
    if (!raw) return null;
    if (typeof raw === "string") return raw;
    return decrypt(this.key, `server ${name}`, raw);
  }

  private apply(): void {
    const { base, live } = this;
    const limit = this.get("upload-limit");
    const keep = this.get("keep-files");
    const issuer = this.get("sso-issuer") ?? base.oidc?.issuer;
    const clientId = this.get("sso-client-id") ?? base.oidc?.clientId;
    const accounts = this.get("sso-new-accounts");
    live.publicUrl = this.get("public-url") ?? base.publicUrl;
    live.maxUploadBytes = limit ? Number(limit) * MB : base.maxUploadBytes;
    live.fileRetentionDays = keep ? Number(keep) || 0 : base.fileRetentionDays;
    live.giphyApiKey = this.get("giphy-key") ?? base.giphyApiKey;
    live.defaultLogin = (this.get("login") as Live["defaultLogin"] | null) ?? base.defaultLogin;
    live.oidc =
      issuer && clientId
        ? {
            issuer,
            clientId,
            clientSecret: this.get("sso-client-secret") ?? base.oidc?.clientSecret ?? null,
            usernameClaim: this.get("sso-username-claim") ?? base.oidc?.usernameClaim ?? "preferred_username",
            autoCreate: accounts ? accounts === "yes" : (base.oidc?.autoCreate ?? false),
          }
        : null;
    this.changed();
  }

  list(): ServerSetting[] {
    const { live } = this;
    const now: Partial<Record<SettingName, string>> = {
      login: live.defaultLogin,
      "upload-limit": `${live.maxUploadBytes / MB} MB`,
      "keep-files": live.fileRetentionDays ? `${live.fileRetentionDays} days` : "forever",
      "sso-username-claim": live.oidc?.usernameClaim ?? "preferred_username",
      "sso-new-accounts": live.oidc?.autoCreate ? "yes" : "no",
    };
    return serverSettings.map(({ name, secret }) => {
      const set = !!this.store.getSetting(name);
      // A secret that's there but can't be read isn't one we have.
      if (secret) return { name, secret: true, set: set && this.get(name) !== null, value: null };
      return { name, set, value: now[name] ?? this.get(name) };
    });
  }

  /** Null: back to the default. Returns what else the admin should know. Throws with what's wrong with the value. */
  set(name: SettingName, typed: string | null): string[] {
    const notes: string[] = [];
    const value = typed === null ? null : typed.trim();
    if (value !== null && (!value || value.length > 2000 || /[\x00-\x1f\x7f]/.test(value))) bad("One line of text");
    const clean = value === null ? null : PARSE[name](value);
    if (name === "sso-issuer" && this.store.getSetting("sso-client-secret")) {
      // It was given to the one provider, and would be sent to the other.
      const old = this.get("sso-issuer");
      if (!old || !clean || new URL(old).origin !== new URL(clean).origin) {
        this.store.setSetting("sso-client-secret", null);
        notes.push("The client secret was for the provider before, so it's forgotten. If the new one has one: /settings set sso-client-secret");
      }
    }
    const secret = serverSettings.find((s) => s.name === name)!.secret;
    this.store.setSetting(name, clean === null ? null : secret ? encrypt(this.key, `server ${name}`, clean) : clean);
    this.apply();
    const { oidc, defaultLogin } = this.live;
    if (!oidc && (name.startsWith("sso-") || defaultLogin === "sso")) notes.push(`SSO is off until both sso-issuer and sso-client-id are set.`);
    return notes;
  }
}
