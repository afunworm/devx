// Signing in: SSO (approve in another tab) or username and password / invite code. The server answers with a cookie.
import { MIN_PASSWORD, type LoginResponse, type ServerInfo, type SsoPollResponse } from "@devx/protocol";
import type { Api } from "devx/web";
import { h } from "./dom.js";

const deviceName = () => {
  const ua = navigator.userAgent;
  const what = /iPhone|iPad/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android phone" : /Windows/.test(ua) ? "Windows browser" : "browser";
  return `${what} (web app)`;
};

const safeUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : "#");

export async function login(root: HTMLElement, api: Api, note = ""): Promise<void> {
  const box = h("div", { class: "login" });
  root.className = "";
  root.replaceChildren(box);
  const error = h("p", { class: "error", role: "alert", text: note });
  const say = (text: string) => (error.textContent = text);
  const head = (text: string) => [h("h1", { text: "/dev/x" }), h("p", { text })];
  let info: ServerInfo | null = null;
  try {
    info = await api.info();
  } catch (err) {
    say((err as Error).message);
    box.replaceChildren(...head("Everything is a file, including your coworkers."), error, h("button", { class: "go main", text: "Try again", on: { click: () => void login(root, api) } }));
    return;
  }

  const done = (r: LoginResponse | SsoPollResponse) => r.status === "ok" && location.reload();

  const setup = () => {
    const code = h("input", { name: "code", autocomplete: "off", autocapitalize: "characters", autocorrect: "off", spellcheck: "false", required: true });
    const user = h("input", { name: "username", autocomplete: "username", autocapitalize: "none", autocorrect: "off", spellcheck: "false", required: true });
    const pass = h("input", { name: "new-password", type: "password", autocomplete: "new-password", minlength: MIN_PASSWORD, required: true });
    const submit = h("button", { class: "go main", type: "submit", text: "Set it up" });
    const form = h(
      "form",
      {
        on: {
          submit: async (e: Event) => {
            e.preventDefault();
            say("");
            submit.disabled = true;
            try {
              done(await api.setup({ code: code.value, account: { username: user.value, password: pass.value, deviceName: deviceName() }, address: location.origin }));
            } catch (err) {
              say((err as Error).message);
            }
            submit.disabled = false;
          },
        },
      },
      h("label", {}, "Setup code, from the server's log", code),
      h("label", {}, "Your username", user),
      h("label", {}, `Choose a password (at least ${MIN_PASSWORD} characters)`, pass),
      submit,
    );
    box.replaceChildren(...head("This server is new: nobody has an account yet. You'll be its admin. (To bring over a devchat server, set this one up in the devx terminal app instead.) After that, /settings in the chat has the upload limit, GIF search and SSO."), error, form);
  };

  const start = () => {
    const user = h("input", { name: "username", autocomplete: "username", autocapitalize: "none", autocorrect: "off", spellcheck: "false", required: true });
    const pass = h("input", { name: "password", type: "password", autocomplete: "current-password", required: true });
    const fresh = h("input", { name: "new-password", type: "password", autocomplete: "new-password", minlength: MIN_PASSWORD });
    const freshLabel = h("label", { hidden: true }, `That's your invite code. Choose a password (at least ${MIN_PASSWORD} characters)`, fresh);
    const submit = h("button", { class: `go${info.sso ? "" : " main"}`, type: "submit", text: "Sign in" });
    const form = h(
      "form",
      {
        on: {
          submit: async (e: Event) => {
            e.preventDefault();
            say("");
            submit.disabled = true;
            try {
              const r = await api.login({ username: user.value, secret: pass.value.trim(), deviceName: deviceName(), ...(freshLabel.hidden ? {} : { newPassword: fresh.value }) });
              if (r.status === "set-password") {
                freshLabel.hidden = false;
                fresh.required = true;
                fresh.focus();
              } else done(r);
            } catch (err) {
              say((err as Error).message);
            }
            submit.disabled = false;
          },
        },
      },
      h("label", {}, "Username", user),
      h("label", {}, "Password, or invite code", pass),
      freshLabel,
      submit,
    );
    box.replaceChildren(
      ...head("Everything is a file, including your coworkers."),
      error,
      ...(info.sso ? [h("button", { class: "go main", type: "button", text: "Sign in with SSO", on: { click: () => void sso() } }), h("p", { text: "or with a password:" })] : []),
      form,
    );
  };

  const sso = async () => {
    say("");
    try {
      const s = await api.ssoStart(deviceName());
      let cancelled = false;
      const open = h("a", { class: "go main", href: safeUrl(s.verificationUriComplete ?? s.verificationUri), target: "_blank", rel: "noreferrer", text: "Open the sign-in page" });
      box.replaceChildren(
        ...head("Approve this code on the sign-in page, then come back here:"),
        h("div", { class: "code", text: s.userCode }),
        open,
        error,
        h("button", { class: "go", type: "button", text: "Back", on: { click: () => ((cancelled = true), start()) } }),
      );
      const until = Date.now() + s.expiresIn * 1000;
      let wait = s.interval;
      while (!cancelled && Date.now() < until) {
        await new Promise((r) => setTimeout(r, wait * 1000));
        if (cancelled) return;
        try {
          const r = await api.ssoPoll(s.handle);
          if (r.status === "ok") return void done(r);
          wait = r.interval;
          say("");
        } catch (err) {
          // Offline for a moment (phones pause pages in the background): keep asking.
          if ((err as { status?: number }).status !== 0) throw err;
        }
      }
      if (!cancelled) throw new Error("That took too long. Try again.");
    } catch (err) {
      start();
      say((err as Error).message);
    }
  };
  if (info.setup) setup();
  else start();
}
