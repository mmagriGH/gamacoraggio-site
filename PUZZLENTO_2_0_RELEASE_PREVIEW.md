# Puzzlento 2.0 staged website update

This branch is a preview only. Production main remains unchanged. Cloudflare may build a branch preview. The four updated pages use noindex/nofollow and explicitly describe 2.0 as unreleased. Before production merge:

1. Confirm the signed 2.0 build is publicly available in the App Store and core/native release gates pass.
2. Remove PREVIEW_ONLY robots meta tags from the four pages, remove preview notices, change badges to Available now and publish the final privacy effective date. Keep canonical URLs unchanged.
3. Rebase against current main to preserve unrelated app changes. Verify support/privacy links, responsive layout, Apple link and canonical metadata.
4. Merge only after approval. Do not advertise a discount before confirming its active App Store price.

Counts: 17 games, 573 puzzles, 51 free starters, 522 paid puzzles, one rotating daily premium puzzle, 20 optional seasonal themes plus Classic, ten collections, 17 visual tutorials.

Additional 2.0 features: Quiet Moments, favorites, journal, seven generated puzzle engines, three larger Arrowwords and four evergreen environments. The optional CloudKit implementation remains disabled pending signed two-device validation; do not advertise cloud sync until it is enabled and verified. All preview-only safeguards remain in place.

Polish preview: named garden collectibles, seasonal garden palettes, shared guidance preferences, optional on-device rule paraphrasing, deterministic adaptive daily difficulty, interactive walkthroughs, Kakuro combinations and Sound Studio preference matching. These remain preview claims until app validation and release. No production deployment is authorized by this preview update.
