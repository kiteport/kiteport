# The Kiteport mark is a moored kite: one thread from a kite to a port light

Date: 2026-12-23 · Status: accepted

Issue #38 asked for a real icon and README hero that keep the kite motif. Both use one idea: the kite
string is a thread, the amber light is the port, and each cloud is a machine.

**Decision**

- **Icon** (`docs/assets/brand/icon.svg`): a tilted four-sail kite whose string sweeps down to an amber
  light. Plain shapes only, so the same file works from 16px to 1024px.
- **Hero** (`docs/assets/hero.svg`): three kites, each at its own cloud with a shell prompt, tied to one
  harbour light. No fake app window. It says "Unofficial" because link cards show it without the README.
- **One source per image:** `node scripts/kiteport/export-brand-assets.mjs` renders every PNG and ICO
  from those two SVGs. Never edit the exports.
- **T3 Code project icon:** `t3.json` `iconPath` points at the icon. A root `favicon.svg` would add
  nothing, because `ProjectFaviconResolver` reads `iconPath` first.
- **Web client:** the favicon, PWA icons and splash use the Kiteport icon from `apps/web/public`. The
  server build used to replace them in `dist/client` with T3 Code's blueprint icons; it no longer does.
- **Left alone:** `T3AppIcon.tsx` shows the T3 Code GitHub App during GitHub sign-in, so it has to match
  what GitHub shows. The desktop, mobile and hosted-web builds still use T3 Code's icons, but Kiteport
  does not ship them.

**Council** (scores out of 10, on rough drafts)

| Direction                                | GPT 6.3 Astra | DeepSeek V4.1 Flash 1214 Uncensored |
| ---------------------------------------- | ------------- | ----------------------------------- |
| Icon A: moored kite (chosen)             | 9             | 5.5                                 |
| Icon B: K monogram                       | 6             | 6.5                                 |
| Icon C: kite as an anchor shank          | 7             | 7.5                                 |
| Hero H1: one port, many threads (chosen) | 9.5           | 8.5                                 |
| Hero H2: harbour panorama                | 7             | 6.5                                 |
| Hero H3: schematic                       | 6             | 6                                   |

The icon vote was split. A won because it is the only one that reads as a kite first, and it is a single
piece of the hero. DeepSeek's objections to the draft (a smudge at 16px, a thin string, empty corners, a
tile that vanishes on dark backgrounds) were fixed with a thicker string swept under the kite, a larger
light, stronger sail contrast and a lighter tile. DeepSeek scored the finished change 8/10 and its valid
findings were fixed; Astra could not review it because Codex was down.

**Rejected**

- K monogram: loses the kite, and both reviewers saw Kotlin in it.
- Kite anchor: reads as a gem in a cradle before it reads as an anchor.
- Harbour panorama: decorative, says nothing about threads or machines.
- Schematic: repeats the README's architecture diagram, and its labels are unreadable on a phone.

Both reviewers noted that Kite, the discontinued AI coding assistant, also used blue kite imagery. The
swept string and amber light are the difference. This was a visual check, not a trademark search.

**Uploading to GitHub**

GitHub has no API for either image, so an owner uploads them by hand:

- Organization avatar: <https://github.com/organizations/kiteport/settings/profile> → Profile picture →
  `docs/assets/brand/avatar-1024.png` (`avatar-512.png` is the smaller copy). Repositories have no
  avatar of their own; `kiteport/kiteport` shows this one.
- Repository link card: <https://github.com/kiteport/kiteport/settings> → Social preview → Edit →
  `docs/assets/brand/social-preview.png` (1280x640).
