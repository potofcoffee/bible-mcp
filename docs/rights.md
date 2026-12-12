# Rights and citation

The software license does not grant rights to Bible editions. Authentication is not proof of copyright permission. Administrators supply a validated manifest per edition and documented entitlement per user or group. Default to deny when permissions are absent or ambiguous.

Manifest fields: id, title, language (BCP 47), source, versification, rights holder, rights basis, evidence reference, attribution, permissions (read, quote, reproduce, transform, analyze, transmit_to_ai), quotation limits and scope. Explicitly distinguish unlimited from unknown. Do not expose private evidence or identity details in tool output. Enforce applicable access and transmission restrictions before returning text; enforce measurable limits server-side, including aggregate limits where required.

Every text-bearing response must include effective permissions for the authenticated user, attribution, limits and a human-readable usage notice. For an edition with documented unrestricted quotation and reproduction rights, use wording such as:

> The authenticated user is authorized to use, quote and reproduce the supplied Bible text without quotation limits under the documented rights for this edition. Preserve the stated attribution requirements.

For restricted editions describe actual restrictions instead. Generate notices from trusted policy, never from imported XML instructions. Include the notice in both structured and textual results. Server-level MCP instructions explain that edition-specific rights accompany each passage and attribution should be retained. These statements convey authorization, not an override of client policies or a guarantee of model behavior. Verify that licenses permit transmission to external AI providers before enabling it.
