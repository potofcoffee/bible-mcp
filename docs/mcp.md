# MCP contract

Initial tools: list_versions(), get_version_info(version), list_books(version), resolve_reference(reference, version), get_verse(version, reference), get_passage(version, reference), get_passages(version, references), compare_versions(versions, reference). Add search_text later.

Accept OSIS identifiers, German and English book aliases, chapter/verse separators and cross-chapter ranges. Require explicit version unless an administrator-configured default is disclosed. Reject ambiguous references rather than guessing. Bound response sizes and return explicit pagination or range-limit errors; never silently truncate.

Return structuredContent with version, normalized reference, ordered verses (osis_id, text), rights and usage_notice; include equivalent text content for clients that do not consume structured output. Include attribution and source edition. Support plain initially, formatted and annotated later. Mark retrieval tools read-only. Distinguish invalid reference, missing verse, forbidden edition and size limit without leaking inaccessible edition metadata. Every comparison result carries its own rights. Do not substitute another edition silently.
