# Trout brand assets

The mark, wordmark, lockups, favicons and tokens for Trout. Everything here is
plain SVG or PNG: no fonts, no external requests.

## Files

| File | What it is for |
| --- | --- |
| `tokens.json` | Every brand value: colours per theme, status and priority colours, the accent rules, type scale, radii, spacing and the mark's geometry. The one source the other files are checked against |
| `mark.svg`, `mark-dark.svg` | The mark, a trout in profile, with its stripe (the lateral line) in a sample accent, for light and dark backgrounds |
| `mark-mono.svg`, `mark-mono-dark.svg` | The mark with no accent: the stripe is cut out of the body |
| `wordmark.svg`, `wordmark-dark.svg` | "trout", outlined to paths, in the light and dark text colours. The viewBox is tight on the ink, so it can be lined up against the mark |
| `lockup-pond.svg` | The Pond header lockup: mark, wordmark, a divider and "Pond" |
| `lockup-board.svg` | The board header lockup, with a sample app ("Stock") and board ("Product board") |
| `favicon.svg`, `favicon-dark.svg` | The app tile, for browser tabs in light and dark |
| `favicon-16.png`, `favicon-32.png`, `favicon-180.png`, `favicon-512.png` | The app tile rendered at each size. The 512 px tile is also the plugin icon |

The lockups are drawn at header size: a 22 px mark, the wordmark at 18 px, and
the words after the divider at 13 or 14 px. They use the light theme and no
accent.

## Regenerating

`npm run brand` writes `site/tokens.css` from `tokens.json`, renders the PNGs
from the SVGs, and copies the files the landing page uses into
`site/img/brand/`. It needs no font.

The wordmark and lockups are outlined once, from Selawik, by a separate script.
Download Selawik by hand into `brand/.font/`, which is git-ignored (never commit
a font file), then run:

```sh
node scripts/brand/outline-wordmark.mjs brand/.font/selawkb.ttf brand/.font/selawksb.ttf
```

The first font is Selawik Bold, used for the wordmark and for text at 650 and
above. The second, Selawik Semibold, is optional and used for the lighter words
in the lockups; without it they are outlined from Bold. The output is the same
byte for byte on every run.

## Credits and licence

The wordmark and lockups are outlined from
[Selawik](https://github.com/microsoft/Selawik) by Microsoft, licensed under the
[SIL Open Font License 1.1](https://openfontlicense.org/open-font-license-official-text/).
The OFL covers the font files, none of which are in this repository. The
outlined wordmark and lockups are artwork made with the font, and ship under
this repository's MIT licence, like everything else in `brand/`.
