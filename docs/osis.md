# OSIS ingestion

Support namespace-aware OSIS XML, both container verses and sID/eID milestones, book/chapter containers, combined verse IDs and cross-chapter ranges. Preserve source order, original identifiers, Unicode combining marks, Hebrew cantillation and Greek polytonic accents. Do not normalize stored source text destructively. Keep optional search normalization separate.

Preserve paragraph, poetry, headings, notes, cross-references, lemma and morphology metadata separately from plain verse text. Exclude notes from plain text. Handle deuterocanonical books and edition-specific versification; never assume all editions share KJV numbering. Cross-edition mapping must be explicit and tested. Reject malformed or unsupported structures with actionable diagnostics; do not silently drop text.

Use streaming, bounded XML parsing with external entities and DTD disabled. Import transactionally, validate duplicate IDs and milestone pairing, record checksums and counts. Keep source files immutable and outside Git. Fixtures must be synthetic or redistributable.
