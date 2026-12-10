# Changelog

## [0.7.0](https://github.com/purr-labs/purr/compare/v0.6.0...v0.7.0) (2026-12-10)


### Features

* **diff:** derive the hide-whitespace view from the shown diff ([#51](https://github.com/purr-labs/purr/issues/51)) ([c52ba4c](https://github.com/purr-labs/purr/commit/c52ba4c26786539519b6a5b340796d63f701702d))
* **moves:** join moves across reflowed calls after every pass ([#53](https://github.com/purr-labs/purr/issues/53)) ([cd1f695](https://github.com/purr-labs/purr/commit/cd1f695a96ac613295479ed90e6ed937cf426d87))


### Bug Fixes

* **git:** canonical diffs — pinned git configuration and a context floor of 1 ([#50](https://github.com/purr-labs/purr/issues/50)) ([365f15e](https://github.com/purr-labs/purr/commit/365f15e0729420a2dce2ce29d316de59a7343339))
* **moves:** keep a move whole when another file shares one of its fragments ([#52](https://github.com/purr-labs/purr/issues/52)) ([de4c8ad](https://github.com/purr-labs/purr/commit/de4c8ad3083fc4c5f8e285915e2fa75c94e51b7a))
* **moves:** seed a lightly edited match only from a line that names something ([#56](https://github.com/purr-labs/purr/issues/56)) ([357e8dc](https://github.com/purr-labs/purr/commit/357e8dc852800a78c499c844db5707566618dfc4))


### Performance Improvements

* **moves:** bridge long edited moves by their fragments' pairs ([#57](https://github.com/purr-labs/purr/issues/57)) ([d4c0f73](https://github.com/purr-labs/purr/commit/d4c0f73cbed872b691b6bd2cfc7a3d75c33b2c46))

## [0.6.0](https://github.com/purr-labs/purr/compare/v0.5.0...v0.6.0) (2026-12-06)


### Bug Fixes

* **account:** credential vault follow-ups: Try again and migration latch races ([c62e45e](https://github.com/purr-labs/purr/commit/c62e45e84004f2dd148dc81781d248c01912862d))
* **account:** store credentials in one encrypted vault so switching accounts stops prompting ([2924a29](https://github.com/purr-labs/purr/commit/2924a297e6356d0f7cb943ee19ad432a558733f0))
* **security:** address CodeQL code-scanning alerts ([#36](https://github.com/purr-labs/purr/issues/36)) ([e4e51fe](https://github.com/purr-labs/purr/commit/e4e51febe2cfe374c5579b196a4401e9a13511fe))
* **web:** diff thread card padding and segmented label overflow ([#23](https://github.com/purr-labs/purr/issues/23)) ([b0de712](https://github.com/purr-labs/purr/commit/b0de7129c2c05292ab7ef9ecd7d04feec5e7b2b9))
* **web:** land "Jump to diff" on the row the diff places the thread's card on ([3cb18b9](https://github.com/purr-labs/purr/commit/3cb18b9f22bd2d536d12042eb2cb43a0a9f7f3bf))
* **web:** land "Jump to diff" where the diff places a thread the session can't open ([#33](https://github.com/purr-labs/purr/issues/33)) ([2f48822](https://github.com/purr-labs/purr/commit/2f48822dd2dc428f105065bc14c38a40aab62003))
* **web:** open "Jump to diff" in the view where GitHub numbers the thread's line ([#25](https://github.com/purr-labs/purr/issues/25)) ([75c80b7](https://github.com/purr-labs/purr/commit/75c80b7ec15766e3ed901294f349b424713d4d28))

## [0.5.0](https://github.com/purr-labs/purr/compare/v0.4.0...v0.5.0) (2026-12-03)


### Bug Fixes

* **desktop:** regenerate the app icons' broken 128 px images ([#21](https://github.com/purr-labs/purr/issues/21)) ([5362805](https://github.com/purr-labs/purr/commit/5362805392c3f22ebc57749c8b45d641bc907e3f))

## [0.4.0](https://github.com/purr-labs/purr/compare/v0.3.0...v0.4.0) (2026-12-03)


### Bug Fixes

* **release:** pass the updater key to the build workflow ([#18](https://github.com/purr-labs/purr/issues/18)) ([33a44af](https://github.com/purr-labs/purr/commit/33a44afb42832a8cfb6bb3fdd8c6631c09ee42d1))
* **release:** swap latest.json with the strong ETag ([#20](https://github.com/purr-labs/purr/issues/20)) ([23d04ae](https://github.com/purr-labs/purr/commit/23d04ae7b96f2b002787cc41efe1ab396e257116))

## [0.3.0](https://github.com/purr-labs/purr/compare/v0.2.1...v0.3.0) (2026-12-03)


### Features

* **account:** one account per identity, sessions bound to it ([9fcc167](https://github.com/purr-labs/purr/commit/9fcc167399cb69fbfe13c1260e840d799d656263))
* **account:** several GitHub identities with explicit sources ([08cc914](https://github.com/purr-labs/purr/commit/08cc9148f019f3da3a9ebb649c2a92fe710ea25b))
* **browse:** show PR diff size in dashboard and session switcher ([4b6e765](https://github.com/purr-labs/purr/commit/4b6e7656010a06ee5006a9ce3149b24c9b266cd2))
* **identity:** "you" means all your identities in court ([e737dbd](https://github.com/purr-labs/purr/commit/e737dbd4380580197849b9a8c6ce6bed55a4c307))
* **identity:** bind each tab to an identity you can switch ([dd02735](https://github.com/purr-labs/purr/commit/dd02735aeb8a2d2f93d2a22aa039e51c7a81aa65))
* **identity:** identity-list usage reports, census, review fixes ([f239466](https://github.com/purr-labs/purr/commit/f239466f22b232cb4fc8307518e8a9ff8a183f18))
* **identity:** keychain Try again in the tab, login rename ([f928126](https://github.com/purr-labs/purr/commit/f92812622f39c0a8685ec676cb34269b0fba0484))
* **identity:** merged browse list across identities ([ca70de0](https://github.com/purr-labs/purr/commit/ca70de0df3ad89a0fe9fc8112e5c32ce05a0a648))
* **identity:** new tabs open as the identity that fits the PR ([a2cfe7e](https://github.com/purr-labs/purr/commit/a2cfe7ecdda3ca46b5eeac3efc097159b238dd71))
* **identity:** per-PR poller currency, restored-tab identities ([80e1571](https://github.com/purr-labs/purr/commit/80e157139ac1c8ef807d1ee499085841df605918))
* **identity:** reach — teams, past involvement, SAML authorize ([22ff29b](https://github.com/purr-labs/purr/commit/22ff29b52fd5d05cde918450ff12ac81815dae20))
* **legal:** expose EULA, privacy notice, and third-party notices in-app ([e8f1963](https://github.com/purr-labs/purr/commit/e8f19632f5784d732bbdb779bd0d17ac483e895f))
* **links:** links follow the configured GitHub host ([0f4795c](https://github.com/purr-labs/purr/commit/0f4795c1628246fdcdf02499c7f7059f1cfe2ad2))
* **release:** hotfix patch releases from release/vX.Y ([#10](https://github.com/purr-labs/purr/issues/10)) ([b3fad09](https://github.com/purr-labs/purr/commit/b3fad09ef77d71056b85d02a0592d3f499d9e7eb))
* **release:** publish GitHub releases by merging the release-please PR ([#6](https://github.com/purr-labs/purr/issues/6)) ([d2495b4](https://github.com/purr-labs/purr/commit/d2495b4032576d6e3d23f5d862beb287367a993e))
* **site:** add static Cloudflare landing page, SEO/AI-agent discovery, and manual deploy workflow ([cef5c55](https://github.com/purr-labs/purr/commit/cef5c55492b26ac215c6828eb27bdddee946724a))
* **symbols:** add diff-native Value Flow tracing ([417100f](https://github.com/purr-labs/purr/commit/417100f49509cd00f3d7ba900bc2b34e25035151))


### Bug Fixes

* **actors:** bot flags, managed-user logins and rate limits ([3ba19b3](https://github.com/purr-labs/purr/commit/3ba19b34a603985b4c436937e9bf02d5656da3d3))
* **avatar:** correct avatars for Enterprise, managed users and bots ([0e50d99](https://github.com/purr-labs/purr/commit/0e50d99af13352a578f82869ccecf59c44f6992e))
* **browse:** support bot authors in PR dashboard author filter ([b9c8bb0](https://github.com/purr-labs/purr/commit/b9c8bb0d6ba79928370b7260a35501887dc6a07b))
* **desktop:** purr's icon on macOS alerts, AppKit-placed traffic lights ([e802149](https://github.com/purr-labs/purr/commit/e802149fd899bd13304a0bf586b9d4c45c7764d5))
* **git:** read partial-clone failures from git itself, not its messages ([#4](https://github.com/purr-labs/purr/issues/4)) ([4a941f4](https://github.com/purr-labs/purr/commit/4a941f4ffa990db06038d20442221c845a6b2a7a))
* **identity:** step-1 leftovers: outbox replay, idle bindings, owed-Viewed records ([aa8898a](https://github.com/purr-labs/purr/commit/aa8898ab40eaf744166baebf2b31061b41dd175f))
* **moves:** align move detection with active whitespace mode ([4e5d389](https://github.com/purr-labs/purr/commit/4e5d3895cc617b6915b3a94edef88b2e8dcb0998))
* refresh stack identity, anchor hidden symbol menu, preserve deleted-thread reply ([cda608b](https://github.com/purr-labs/purr/commit/cda608b630334fab5fd8f57379aa13a8cad069d3))


### Performance Improvements

* **hold-next:** count frame guards in frames, budget CPU per press ([#14](https://github.com/purr-labs/purr/issues/14)) ([db4716b](https://github.com/purr-labs/purr/commit/db4716b27e77119214b99698648b7bf6cb2b5077))
