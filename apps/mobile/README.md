# @thebrain/mobile

The Expo Router client for TheBrain — capture-first, with swipe-to-ask on the
capture screen. Talks to `apps/api` over `EXPO_PUBLIC_API_URL`.

## Prerequisites

| Requirement | Why |
| --- | --- |
| **Node 22+** | Enforced repo-wide (`.nvmrc`, `engine-strict=true`). `nvm use` in the repo root. |
| **JDK 17 — exactly 17** | Hard requirement for the Android build. Not 21, not 23. See below. |
| Android SDK + an emulator or device | `expo run:android` builds and installs a dev client. |
| Xcode + CocoaPods | iOS only. |

First-time setup from a clean clone (run in the repo root):

```bash
pnpm install && pnpm setup:env
```

That writes `apps/mobile/.env` with `EXPO_PUBLIC_API_URL`. Point it at a host
the device can actually reach — `localhost` works for the iOS simulator, but a
physical device or Android emulator needs your machine's LAN IP (the Android
emulator can also use `10.0.2.2` for the host).

## Running

```bash
pnpm --filter @thebrain/mobile dev
```

The API must be up (`pnpm dev` in the repo root, or the `dev` skill).

## Android: JDK 17 is required, and 21/23 will not do

React Native modules request `kotlin { jvmToolchain(17) }`. If no JDK 17 is
installed, Gradle tries to auto-provision one through the foojay resolver, and
`@react-native/gradle-plugin` pins a version of that resolver (0.5.0) which
predates this project's Gradle 9 wrapper. The build fails with:

```
Could not initialize class org.gradle.toolchains.foojay.DistributionsKt
> NoSuchFieldError: JvmVendorSpec does not have member field 'IBM_SEMERU'
```

That error names neither the cause nor the fix. Auto-provisioning is therefore
disabled in `android/gradle.properties`, so a missing JDK 17 now fails with
Gradle's own actionable "no matching toolchain" message instead.

Install JDK 17 (Temurin via SDKMAN shown; Homebrew `brew install --cask
temurin@17` works too):

```bash
sdk install java 17.0.20-tem
```

Then build with `JAVA_HOME` pointed at it:

```bash
JAVA_HOME=$(/usr/libexec/java_home -v 17) pnpm --filter @thebrain/mobile android
```

On Linux, substitute the JDK 17 path directly (e.g.
`JAVA_HOME=/usr/lib/jvm/temurin-17-jdk`). Verify with `java -version` — it must
report `17.x`. If you keep several JDKs around, prefer setting `JAVA_HOME` per
command as above rather than globally; the rest of the monorepo does not care
which JDK is active.

## iOS

```bash
pnpm --filter @thebrain/mobile ios
```

## Known local-dev limitation: recall looks broken under the fake providers

With no `VOYAGE_API_KEY` / `OPENAI_API_KEY` set, embeddings come from the
deterministic hash-based fake. Any question whose wording differs from the stored
text scores near-zero cosine similarity, so **ask** answers "I don't have a
memory about that" even when the memory is there. Capture, list, search, and
notifications all work normally. Set a real embedding key (or run a local Ollama
embedder) to exercise recall.
