# Changelog

## [0.10.0](https://github.com/purr-labs/purr/compare/v0.9.0...v0.10.0) (2026-12-31)


### Features

* **ai:** AI knows the stack a pull request is in ([#192](https://github.com/purr-labs/purr/issues/192)) ([dc3d310](https://github.com/purr-labs/purr/commit/dc3d310ea47b49265aafbd88ccffb7780a857792))
* **ai:** AI reads what people said about the change ([#191](https://github.com/purr-labs/purr/issues/191)) ([e23033e](https://github.com/purr-labs/purr/commit/e23033eb7497590bcf22151c0e004a53834706fd))
* **ai:** ask AI about any lines, or the whole pull request ([#190](https://github.com/purr-labs/purr/issues/190)) ([8e72d61](https://github.com/purr-labs/purr/commit/8e72d617d3c5d8708255fe5d756d49ce00a2c002))
* **ai:** choose a model and effort for each AI provider ([#187](https://github.com/purr-labs/purr/issues/187)) ([85febe8](https://github.com/purr-labs/purr/commit/85febe8de4ce393c3db76813520a36cf05332c13))
* **ai:** explain lines with your own agent or an API key ([#186](https://github.com/purr-labs/purr/issues/186)) ([cb1fc72](https://github.com/purr-labs/purr/commit/cb1fc72a5faa498efaf44f051da98f8d11e8ee80))
* **ai:** questions are kept until a week after the pull request is closed ([#189](https://github.com/purr-labs/purr/issues/189)) ([a51ef1c](https://github.com/purr-labs/purr/commit/a51ef1c3d7e499eabd37f08ff1a5cd9c0a39c3ff))
* every answer and request names its server ([#197](https://github.com/purr-labs/purr/issues/197)) ([6fcf8aa](https://github.com/purr-labs/purr/commit/6fcf8aa469255d62f9753b3a9b765fa6c68ad85b))
* one inbox, finder and recents over all servers ([#198](https://github.com/purr-labs/purr/issues/198)) ([5c4a993](https://github.com/purr-labs/purr/commit/5c4a993cc9ddeff78bb804907c0b1e4177420d76))


### Bug Fixes

* a pull request that can't be closed no longer blocks the others ([#167](https://github.com/purr-labs/purr/issues/167)) ([c36b4f7](https://github.com/purr-labs/purr/commit/c36b4f7c9155913f2659a45e18a0ab0c6a409154))
* a pull request that merged its base many times opens fast again ([#218](https://github.com/purr-labs/purr/issues/218)) ([1735619](https://github.com/purr-labs/purr/commit/1735619ca5e8ebe3d080ceddef9812b7903d0811))
* accounts changed by another purr, a leftover chip, and a lost launch ([#199](https://github.com/purr-labs/purr/issues/199)) ([9ca3a24](https://github.com/purr-labs/purr/commit/9ca3a2423a4e2f2068aa3b2802d802ec71262c4a))
* **accounts:** a slow or failed sign-in read hurts only its own account ([#195](https://github.com/purr-labs/purr/issues/195)) ([256d3b0](https://github.com/purr-labs/purr/commit/256d3b072edfcbec9a8786f427093c404e0c853e))
* **diff:** dragging over line numbers stays in the file it began in ([#188](https://github.com/purr-labs/purr/issues/188)) ([f4e6dfe](https://github.com/purr-labs/purr/commit/f4e6dfe834cf4ee6a03a9c3cca5784c2c6656738))
* **search:** find matches whatever git's colour and column settings are ([#146](https://github.com/purr-labs/purr/issues/146)) ([353c40e](https://github.com/purr-labs/purr/commit/353c40e10e9cc23f67805533a1e71347898808c6))
* **storage:** never clean up or fetch into a repository purr didn't make ([#168](https://github.com/purr-labs/purr/issues/168)) ([0bd9c8b](https://github.com/purr-labs/purr/commit/0bd9c8b3aae093541278e12928792dfa9f228071))
* **storage:** what purr keeps on disk belongs to one server ([#164](https://github.com/purr-labs/purr/issues/164)) ([3b86472](https://github.com/purr-labs/purr/commit/3b8647221a603b9fbe2210803a1f2c907f7d92fb))

## [0.9.0](https://github.com/purr-labs/purr/compare/v0.8.0...v0.9.0) (2026-12-27)


### Features

* **conversation:** find in the conversation pane ([#131](https://github.com/purr-labs/purr/issues/131)) ([63e2485](https://github.com/purr-labs/purr/commit/63e2485a336f97168c23a6286d7bd949df156f43))
* **search:** dock the search panel below the diff, with a preview ([#142](https://github.com/purr-labs/purr/issues/142)) ([68e9e77](https://github.com/purr-labs/purr/commit/68e9e772ffcbca6b2d86db3f9a40111a22e15d5c))
* **search:** match case, whole word, regex and file filters ([#145](https://github.com/purr-labs/purr/issues/145)) ([13a7884](https://github.com/purr-labs/purr/commit/13a7884961bf19275410feb8e44be46ee84333a3))
* **search:** open an artifact result at its match ([#150](https://github.com/purr-labs/purr/issues/150)) ([9850af9](https://github.com/purr-labs/purr/commit/9850af9dc576c0e5c9d95f5c7983f6bde83475cc))
* **search:** search a PR's discussion ([#147](https://github.com/purr-labs/purr/issues/147)) ([19370b6](https://github.com/purr-labs/purr/commit/19370b6aed87f1fa71e098ecf691e760cf81f3ce))
* **trace:** find Go methods and variables in the other files of a folder ([#113](https://github.com/purr-labs/purr/issues/113)) ([888d27a](https://github.com/purr-labs/purr/commit/888d27a45abff0b52521d1914f8ded74b236496c))
* **trace:** find what a name refers to before taking it for a type ([#109](https://github.com/purr-labs/purr/issues/109)) ([6e98e59](https://github.com/purr-labs/purr/commit/6e98e59eac4edc83ea6ce5195d8ed31c3bba8088))
* **trace:** follow a call through a field to the type it holds ([#117](https://github.com/purr-labs/purr/issues/117)) ([954bd33](https://github.com/purr-labs/purr/commit/954bd3381aaf62ea32fa23f5e94e791afdc4e18c))
* **trace:** list only the callers that can reach the method ([#111](https://github.com/purr-labs/purr/issues/111)) ([f82f49a](https://github.com/purr-labs/purr/commit/f82f49af7d1d887202673bdc156d98a28fc2ed17))
* **trace:** match arguments to parameters by one rule in both directions ([#105](https://github.com/purr-labs/purr/issues/105)) ([2e27e16](https://github.com/purr-labs/purr/commit/2e27e16e958a9cabe12e7c79bd3407e0942651e8))


### Bug Fixes

* **boot:** don't ask for a sign-in over a tab the launch may replace ([#119](https://github.com/purr-labs/purr/issues/119)) ([49af9b3](https://github.com/purr-labs/purr/commit/49af9b300df216c1e9b05546764c5968579cb8a0))
* **browse:** select pull requests in a mode that moves nothing ([#124](https://github.com/purr-labs/purr/issues/124)) ([d07407a](https://github.com/purr-labs/purr/commit/d07407a8d499f25628ef57041f6fde264698b8b4)), closes [#122](https://github.com/purr-labs/purr/issues/122)
* **comments:** post a line comment on the line it was written on ([#141](https://github.com/purr-labs/purr/issues/141)) ([9084fbf](https://github.com/purr-labs/purr/commit/9084fbfc9fdcec29084a35243042286d7b3a19db))
* **comments:** switching view during an image upload no longer loses the text ([#152](https://github.com/purr-labs/purr/issues/152)) ([3bc715b](https://github.com/purr-labs/purr/commit/3bc715b87176dc5f376b2d38c440986924508ec5))
* **conversation:** hold the reader's line while the pane's width changes ([#108](https://github.com/purr-labs/purr/issues/108)) ([02dc0cb](https://github.com/purr-labs/purr/commit/02dc0cb171233db18fd82364325f9b5764fcc9a7))
* **diff:** "changed since your review" lists only real changes, and all of them ([#157](https://github.com/purr-labs/purr/issues/157)) ([769f43b](https://github.com/purr-labs/purr/commit/769f43b09d21fb1f7fa69a3821074ce77f9e9829))
* **diff:** align re-indented code with itself, not with stray brackets ([#133](https://github.com/purr-labs/purr/issues/133)) ([db423c2](https://github.com/purr-labs/purr/commit/db423c2a013e5f16e6830c65ae78ef7a28df62ae))
* **diff:** in folder view, notes, comments and picks act on the right file ([#151](https://github.com/purr-labs/purr/issues/151)) ([80550ab](https://github.com/purr-labs/purr/commit/80550ab854d7665b56ce67be1e869f721919d328))
* **diff:** keep the place focus or find scrolled to just after a layout change ([#115](https://github.com/purr-labs/purr/issues/115)) ([5b94816](https://github.com/purr-labs/purr/commit/5b94816e2cf7ae6999c9e9ead2e6fbb1945a2cfd))
* **diff:** open a rendered Markdown file on its first change ([#130](https://github.com/purr-labs/purr/issues/130)) ([0098e96](https://github.com/purr-labs/purr/commit/0098e96444bb2101b2694dd8a26fa991e74be9ec))
* **diff:** scroll to a comment in Markdown whose changes are hidden ([#125](https://github.com/purr-labs/purr/issues/125)) ([a8141cd](https://github.com/purr-labs/purr/commit/a8141cd35f40c142f68d63b318d3c350ce6ae1a1))
* **diff:** Wrap and more or less context keep the line being read in place ([#153](https://github.com/purr-labs/purr/issues/153)) ([118e576](https://github.com/purr-labs/purr/commit/118e576fbc54433cffc448588afa096db549a9bc))
* **history:** don't take a file's name for git's own error ([#126](https://github.com/purr-labs/purr/issues/126)) ([4966fa3](https://github.com/purr-labs/purr/commit/4966fa38013dea35bb50612090b0e024515a8cc0)), closes [#11](https://github.com/purr-labs/purr/issues/11)
* **hooks:** compare a new branch with main again, not the branch below it ([#144](https://github.com/purr-labs/purr/issues/144)) ([4dd9718](https://github.com/purr-labs/purr/commit/4dd9718c60778452666d297e52f920b16f002e47))
* **hooks:** compare a stacked branch with the branch below it ([#127](https://github.com/purr-labs/purr/issues/127)) ([3372f55](https://github.com/purr-labs/purr/commit/3372f550f6703540e94eba2932ee44f42d0b0da3)), closes [#9](https://github.com/purr-labs/purr/issues/9)
* small gaps in bounded reads and the HTML preview ([#120](https://github.com/purr-labs/purr/issues/120)) ([231342d](https://github.com/purr-labs/purr/commit/231342d372ffc24cbc24c1c389e6949e10aac856))
* **trace:** follow Python names to the scope and module they belong to ([#110](https://github.com/purr-labs/purr/issues/110)) ([b51540c](https://github.com/purr-labs/purr/commit/b51540c9ec913fbea32e5c42394ed2bf557b36be))
* **trace:** read each call that sets members by what it takes ([#112](https://github.com/purr-labs/purr/issues/112)) ([6966b97](https://github.com/purr-labs/purr/commit/6966b97b0cd8d56b588e94d320a282ba4aaa0c8d))
* **trace:** tell a type parameter from a type that shares its name ([#116](https://github.com/purr-labs/purr/issues/116)) ([d5305c8](https://github.com/purr-labs/purr/commit/d5305c8716ce68a722de669debe050ed94eda32a))
* **web:** keep the keyboard's selection when a list moves under a resting pointer ([#123](https://github.com/purr-labs/purr/issues/123)) ([9f7c04c](https://github.com/purr-labs/purr/commit/9f7c04c51bb1ddd245f443ecd9c1391d38aedcfd))
* **web:** start each new search at the top of its list ([#129](https://github.com/purr-labs/purr/issues/129)) ([e1ad7ba](https://github.com/purr-labs/purr/commit/e1ad7ba3fd41c452bbe78c36cce114408f7fafd9))

## [0.8.0](https://github.com/purr-labs/purr/compare/v0.7.0...v0.8.0) (2026-12-23)


### Features

* **artifacts:** read GitHub PR artifacts beside the code (M1: the reader) ([#80](https://github.com/purr-labs/purr/issues/80)) ([4b4b93b](https://github.com/purr-labs/purr/commit/4b4b93b1d8caa0559ea2158f5d018816c8b604c7))
* **assets:** load published third-party images through GitHub camo ([#85](https://github.com/purr-labs/purr/issues/85)) ([e2f5f7d](https://github.com/purr-labs/purr/commit/e2f5f7d66f29c4462a709c8e4285f493e135b5a8))
* change a PR's state from the details popover's State badge ([#82](https://github.com/purr-labs/purr/issues/82)) ([9bd6e36](https://github.com/purr-labs/purr/commit/9bd6e3664e3ad22fbad3fe8f179ffe90fe3b26da))
* **highlight:** support the Blood language ([#102](https://github.com/purr-labs/purr/issues/102)) ([fb45219](https://github.com/purr-labs/purr/commit/fb4521996215faca4bec2a45ddb51dddb29be7b7))
* mark PRs ready / convert to draft, and tick task-list checkboxes ([#75](https://github.com/purr-labs/purr/issues/75)) ([c81c9f7](https://github.com/purr-labs/purr/commit/c81c9f7176be01fe16f36f4b558469148ef508bc))
* **markdown:** hold third-party images until the reader loads them ([#84](https://github.com/purr-labs/purr/issues/84)) ([e50425e](https://github.com/purr-labs/purr/commit/e50425ef756b4fd96bf626e1e14cd96efe423134))
* **mermaid:** render every diagram in an isolated frame ([#86](https://github.com/purr-labs/purr/issues/86)) ([a45f41f](https://github.com/purr-labs/purr/commit/a45f41f689defb3d8762125eeb5439b27260f3a4))
* **moves:** draw an arrow between the ends of a same-file move ([#101](https://github.com/purr-labs/purr/issues/101)) ([50d64ea](https://github.com/purr-labs/purr/commit/50d64ea2a518114d0ca0c9934a94eeb63a7a65f4))
* **moves:** frame both ends of a moved block in the diff ([#99](https://github.com/purr-labs/purr/issues/99)) ([3650cbd](https://github.com/purr-labs/purr/commit/3650cbdbac4af5836dc5d21ca0c38418fc4fab81))
* **review:** show Copilot code review's comment severity ([#78](https://github.com/purr-labs/purr/issues/78)) ([e4fc787](https://github.com/purr-labs/purr/commit/e4fc787842dbe1a5cfb390ef0f38a1263150487e))
* **trace:** link each part of a result to the name that takes it ([#104](https://github.com/purr-labs/purr/issues/104)) ([bd1c1de](https://github.com/purr-labs/purr/commit/bd1c1de2ead85c1359a99af6d4d25784c49cac48))


### Bug Fixes

* **artifacts:** a hidden Compare keeps its images when the comparison mode changes elsewhere ([#95](https://github.com/purr-labs/purr/issues/95)) ([9f75ecb](https://github.com/purr-labs/purr/commit/9f75ecb3ffc116086f6ec00012d7bdd7fd39a2b3))
* **artifacts:** keep the HTML preview on same-page links in WebKit, and tidy its prompts ([#91](https://github.com/purr-labs/purr/issues/91)) ([3bdd63a](https://github.com/purr-labs/purr/commit/3bdd63a407932aa3930c54cc8dc20b016588e4c1))
* **artifacts:** wait on the panes' own diffs, as a dependent query ([#100](https://github.com/purr-labs/purr/issues/100)) ([036d85d](https://github.com/purr-labs/purr/commit/036d85db2013dea45a36963deb7fb7b5f3847533))
* **boot:** hold the splash until a signed-out `purr <local change>` opens it ([#94](https://github.com/purr-labs/purr/issues/94)) ([3f7747d](https://github.com/purr-labs/purr/commit/3f7747d40e5a023efba8747d772936f1377fa0ee))
* **boot:** settle the route when `purr <pr>` names the restored active tab ([#83](https://github.com/purr-labs/purr/issues/83)) ([a4b7a3d](https://github.com/purr-labs/purr/commit/a4b7a3daf9758d33caedf4521415fbd95a39178d))
* bound blob, manifest and artifact-body reads to their size limits ([#89](https://github.com/purr-labs/purr/issues/89)) ([8f1b426](https://github.com/purr-labs/purr/commit/8f1b426ec57f3fb0c192b0006830b25687378266))
* **conversation:** keep the reader's place in the Conversation pane on WebKit ([#88](https://github.com/purr-labs/purr/issues/88)) ([b201c4f](https://github.com/purr-labs/purr/commit/b201c4f51c6628e5ded8535dc7b04a31aea5ed3c))
* **diff:** say when the blame column's blame couldn't be read ([#96](https://github.com/purr-labs/purr/issues/96)) ([8297033](https://github.com/purr-labs/purr/commit/8297033fe8caf77af2ffc892e7765408bae80fc3))
* **dock:** keep the dock in step with the store under StrictMode ([#98](https://github.com/purr-labs/purr/issues/98)) ([2f51e4e](https://github.com/purr-labs/purr/commit/2f51e4e17e990d635c8c427887fb20e8d34314b8))
* **merge:** rebase stacks in isolation and push the branches atomically ([#81](https://github.com/purr-labs/purr/issues/81)) ([e275383](https://github.com/purr-labs/purr/commit/e275383f7d8014a25eb596c8bbdc2803ed825636))
* **tabs:** leave out a local tab that can't be read instead of failing the whole tab batch ([#93](https://github.com/purr-labs/purr/issues/93)) ([40bd54e](https://github.com/purr-labs/purr/commit/40bd54eacf9b2d0eef9dd529fdd212937a2ac4c7))
* **themes:** improve contrast across diffs and review controls ([#76](https://github.com/purr-labs/purr/issues/76)) ([7b45003](https://github.com/purr-labs/purr/commit/7b45003e35471372a6f7631d4a3e6dcb0535ba4b))
* **trace:** stop false links that every language shares ([#103](https://github.com/purr-labs/purr/issues/103)) ([5b15cfb](https://github.com/purr-labs/purr/commit/5b15cfb6e64c0acbc32a29d848dbfae4a5b6db04))


### Performance Improvements

* raise memory-tabs heapAfterCloseMB budget to 20.6 ([#87](https://github.com/purr-labs/purr/issues/87)) ([429ed25](https://github.com/purr-labs/purr/commit/429ed25f2b9eaef28a59dccffbb709fbd5baea08))

## [0.7.0](https://github.com/purr-labs/purr/compare/v0.6.0...v0.7.0) (2026-12-15)


### Features

* **demo:** an interactive demo change served by a local provider ([#62](https://github.com/purr-labs/purr/issues/62)) ([569c785](https://github.com/purr-labs/purr/commit/569c7850628386495d835a72cd24c44dde5a4c83))
* **diff:** derive the hide-whitespace view from the shown diff ([#51](https://github.com/purr-labs/purr/issues/51)) ([c52ba4c](https://github.com/purr-labs/purr/commit/c52ba4c26786539519b6a5b340796d63f701702d))
* **diff:** render standalone .mmd/.mermaid files in DiffPane and BlobPane ([9d14e99](https://github.com/purr-labs/purr/commit/9d14e9957e8a0b75946043633348a9f38b0b8a78))
* **markdown-diff:** render inline Mermaid diagrams in MarkdownDiffView ([af9a8c0](https://github.com/purr-labs/purr/commit/af9a8c00320b5cd11ef1e95d6eb0bca7c0c1619b))
* **markdown:** render Mermaid diagrams across prose surfaces ([d4fbcf4](https://github.com/purr-labs/purr/commit/d4fbcf4adaadc03c6f6f4ec3cca821d0064f005c))
* **mermaid:** add click-node-to-source-line and semantic diff highlighting ([6429a76](https://github.com/purr-labs/purr/commit/6429a7686ccb7ba40a4cdd8a8293ed4c9e86623b))
* **mermaid:** add interactive pan/zoom, synced 2-up view, and SVG download ([ab6f895](https://github.com/purr-labs/purr/commit/ab6f8959b3c2399423203b161d637b63f52d7fcb))
* **moves:** join moves across reflowed calls after every pass ([#53](https://github.com/purr-labs/purr/issues/53)) ([cd1f695](https://github.com/purr-labs/purr/commit/cd1f695a96ac613295479ed90e6ed937cf426d87))
* **providers:** one operation interface for every provider ([#40](https://github.com/purr-labs/purr/issues/40)) ([eff0168](https://github.com/purr-labs/purr/commit/eff01688c122d9f1e4b1ef04d5eb0645c48936ab))
* **providers:** per-provider capabilities ([#38](https://github.com/purr-labs/purr/issues/38)) ([fb674b0](https://github.com/purr-labs/purr/commit/fb674b00ae2a0d9c95e1e71483a242f9f51a1897))
* **providers:** serve local changes through one change entry ([#61](https://github.com/purr-labs/purr/issues/61)) ([da87652](https://github.com/purr-labs/purr/commit/da876525a38edd81b0cab9a87875b38b68d00d5a))
* **providers:** serve local changes without an account ([#46](https://github.com/purr-labs/purr/issues/46)) ([6585737](https://github.com/purr-labs/purr/commit/6585737c7ef3e18bf4c458ff3316ce1ac4bc0f38))
* **server:** PR locators and identity keys on the wire ([#31](https://github.com/purr-labs/purr/issues/31)) ([b8620c4](https://github.com/purr-labs/purr/commit/b8620c45039d1a887b16f183f2a1693b6818ced7))
* **server:** serve a PR's reads on routes scoped to its binding ([#47](https://github.com/purr-labs/purr/issues/47)) ([e942476](https://github.com/purr-labs/purr/commit/e942476e5017c6e503778be57168d6194423b820))
* **theme:** replace Purrcelain with Purrsian ([#74](https://github.com/purr-labs/purr/issues/74)) ([0a225f3](https://github.com/purr-labs/purr/commit/0a225f30b0db96da560baae61037d38ab009ee4a))
* **web:** every change through its provider; durable writes ([#60](https://github.com/purr-labs/purr/issues/60)) ([ebe1145](https://github.com/purr-labs/purr/commit/ebe1145c300c8e0cc5e702c3c90e754fe218b15f))
* **web:** name PRs and identities only by key ([#39](https://github.com/purr-labs/purr/issues/39)) ([f4b23a1](https://github.com/purr-labs/purr/commit/f4b23a1b9ab1d3f795418ec79a19d43877f01474))


### Bug Fixes

* base-side blame in the heatmap gutter; re-indented lines' old side under Ignore Whitespace; lightbox under macOS traffic lights ([#73](https://github.com/purr-labs/purr/issues/73)) ([9966fa4](https://github.com/purr-labs/purr/commit/9966fa43e7692b3ad7ef266465eba8972fa42aaa))
* **git:** canonical diffs — pinned git configuration and a context floor of 1 ([#50](https://github.com/purr-labs/purr/issues/50)) ([365f15e](https://github.com/purr-labs/purr/commit/365f15e0729420a2dce2ce29d316de59a7343339))
* **merge:** no target-changed notice under a merged PR ([#27](https://github.com/purr-labs/purr/issues/27)) ([0cb2a7a](https://github.com/purr-labs/purr/commit/0cb2a7aa499c679f054443e3e60c3a20fb636441))
* **mermaid:** harden inline SVG sanitization and confine &lt;style&gt; rules ([f0f5d32](https://github.com/purr-labs/purr/commit/f0f5d32e1d80d35a38757931759f299c154f1321))
* **moves:** keep a move whole when another file shares one of its fragments ([#52](https://github.com/purr-labs/purr/issues/52)) ([de4c8ad](https://github.com/purr-labs/purr/commit/de4c8ad3083fc4c5f8e285915e2fa75c94e51b7a))
* **moves:** mark code git splits around an unchanged row as moved ([#59](https://github.com/purr-labs/purr/issues/59)) ([48c1e75](https://github.com/purr-labs/purr/commit/48c1e75de22decaafa8941ccb3c1fa10d16b46c2))
* **moves:** seed a lightly edited match only from a line that names something ([#56](https://github.com/purr-labs/purr/issues/56)) ([357e8dc](https://github.com/purr-labs/purr/commit/357e8dc852800a78c499c844db5707566618dfc4))
* **perf:** build a --base checkout the way this one is built ([#42](https://github.com/purr-labs/purr/issues/42)) ([7832f47](https://github.com/purr-labs/purr/commit/7832f471e39d1d3f8a25ca980417554c8ede415b))
* **search:** match a regex query in a worker, against a deadline ([#45](https://github.com/purr-labs/purr/issues/45)) ([fbaaaa1](https://github.com/purr-labs/purr/commit/fbaaaa144b9a0e68849d00b3432b8317840ed791))
* **server:** bind an asset read's token to the first hop's URL and a current lease ([#43](https://github.com/purr-labs/purr/issues/43)) ([7ccec15](https://github.com/purr-labs/purr/commit/7ccec151e525a76f5ea8eec0187e6cc5b127cd85))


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
