# Developing OpenMontage for Nimi

This branch integrates [OpenMontage](https://github.com/OpenMontageInc/OpenMontage) through upstream commit `816c0f8a`. App versions are independent of upstream tags. The original pipeline definitions, schemas and media tools remain the production contracts. See [PRODUCT.md](PRODUCT.md) for the intended scope and [NIMI_APP.md](NIMI_APP.md) for the current user journey.

## Production boundaries

Backlot owns project history, stage approvals, source selection, captions, rendering and export. Nimi App Shell owns account and model choices. Runtime handles model execution. The PC media worker uses FFmpeg, AudioMixer, the existing subtitle tools and Remotion without receiving provider keys.

The shipped catalogue includes twelve upstream workflows plus the quick explainer. The current renderer covers the following paths.

- The quick explainer accepts a brief or a prepared script split into 1–12 scenes. Each scene requires narration and an image description before asset approval.
- Hybrid supports a primary image or video per scene, imported media, generated speech and optional music. Selection revisions are checked on submission. Instrumental backing depends on the selected music capability profile.
- Talking head uses a single supplied camera clip. Only timestamped transcription requires a model. The script comes from the returned word times, and corrections feed the SRT and VTT files. The cut uses source time. Captions and the original audio share its offset and playback rate. The reviewer confirms the image, sound, intent and any burned captions before export.

The other workflows and optional tools remain incomplete. No live-model result follows from running the media fixtures. Check a real transcription, user review, export destination and remote reconnect separately before release.

## Development

Use the Node and pnpm versions in `package.json` and a signed-in Nimi Home with Developer Mode enabled. The desktop media bundle uses Node 24.24.0. Both archive checksums are pinned from the [Node distribution manifest](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt). The composer has its own npm lockfile.

```powershell
pnpm install --frozen-lockfile
py -3 -m venv .venv
.venv/Scripts/python -m pip install 'pip>=26.2.2' -r app_runtime/requirements-media.txt
npm --prefix remotion-composer ci
pnpm run sync
pnpm run check
pnpm run test:app
pnpm run build:web:release
pnpm exec nimi-app build --target windows-x86_64 --production
pnpm exec nimi-app pack --target windows-x86_64 --production
pnpm run dev -- --resume <selector> --cdp-port 9236
```

On macOS Apple Silicon, use the same public dependency installation and lifecycle commands, with this native media setup and target:

```sh
python3 -m venv .venv
.venv/bin/python3 -m pip install 'pip>=26.2.2' -r app_runtime/requirements-media.txt
npm --prefix remotion-composer ci
pnpm exec nimi-app build --target macos-aarch64 --production
pnpm exec nimi-app pack --target macos-aarch64 --production
pnpm run dev -- --resume <selector> --cdp-port 9236
```

`predev` prepares the pinned native FFmpeg/FFprobe distribution. Production builds bundle Python 3.14.4, Node 24.24.0, the locked composer and its headless browser. The build uses pip 26.2.2 to install the media dependencies and removes pip before packaging. Installed users do not need a separate Python, Node or Homebrew setup. Archive checksums are pinned for both platforms. Use a Python version supported by the pinned media wheels for development (the packaged build uses 3.14.4).

The official scaffold was integrated using app-tools' existing-App adoption workflow. There is no managed scaffold lock. `sync` maintains package-owned projections; `check`, `dev`, `app:build` and `pack` use the official lifecycle owners. The App-owned build adds the selected media runtime. Native media and checkpoint tests run against that completed package during the build; `test:app` runs the application control tests without requiring media setup.

To reopen an existing development project, list registrations with `pnpm exec nimi-app dev --list-registrations`, then use `pnpm run dev -- --resume <selector> --cdp-port 9236`. Selectors belong to the current Desktop session; list again after restarting Nimi. A new development registration has its own project data. CDP acceptance attaches to the exact Desktop-supervised OpenMontage window. The media path resolver selects the native Python, Node, FFmpeg and browser locations. On macOS, media workers run in owned process groups so cancellation includes their child tools. Packaged media is added before ad-hoc signing; this supplies neither Developer ID nor notarization.

## Verification

Run `pnpm run typecheck`, `pnpm exec tsc -p tsconfig.electron.json --noEmit`, `pnpm run test:app` and the storefront production check. After building a native package, run `pnpm run test:media`. The packaged checks use generated color and tone fixtures to verify camera timing, subtitle gaps and playback speed. The timestamps in that fixture are supplied explicitly. Run the Python tests with `python -m pytest tests -m "not live_api"` for offline coverage.

To resume an interrupted render, reconnect to the same PC and request the original result. A render whose reviewed inputs changed cannot replace the current draft. Use the same development registration when testing recovery.

## Release and licensing

Before the first release, follow the [app-tools publishing setup](https://github.com/nimiplatform/nimi/blob/main/app-tools/README.md#publishing-on-github).
Configure `NIMI_REPOSITORY_ADMIN_TOKEN` in this repository's Actions secrets with
**Administration: Read-only**. It only checks tag protection and Release
immutability; actual Release uploads use GitHub's built-in token. Local
development does not need this credential. A secret in another App repository
is not inherited.

The declared targets are Windows x86_64 and macOS Apple Silicon (ARM64). Intel macOS is not a declared target. Release through the managed protected-tag GitHub workflow, immutable Release assets and the separate Nimi App Registry review. The Nimi platform account does not supply GitHub publishing credentials.

The upstream AGPL license is retained. Bundled components keep their own terms and notices; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The publisher has confirmed Remotion Free License eligibility.

## Support

Report the App version and failed operation through this fork's issue tracker. Include diagnostics when useful, and exclude credentials and private source material.
