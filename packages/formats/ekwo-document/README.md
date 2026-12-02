# `@nexgen-os/ekwo-document` — the lines of a settlement as Ekwo OS drafts

Writes the lines a settlement gives — for each contract and each interval
a price holds, who pays whom, how much energy, at what price, for what
amount (the `settlement` result of an engine,
[`settlement.ts`](../../core/src/connectors/settlement.ts)) — as the drafts
[Ekwo OS](https://github.com/Ekwo-ai/ekwo-os) creates: the arguments of its
`create_document`, the MCP tool, the command and the `createDocument()` of
its core. The invoice is Ekwo OS's, which knows who is legally a party, the
tax and the number ([decision 0010](../../../docs/decisions/0010-the-participant-is-billed-ekwo-os-keeps-the-invoice.md)).
MIT; no dependency, no database, no network.

| A settlement line | An Ekwo draft |
|---|---|
| the organisation sells (`seller.contact_id` null) | a `sale_invoice` of the organisation's Ekwo company to the Ekwo contact of the buyer |
| the organisation buys (`buyer.contact_id` null) | a `purchase_invoice` of that company from the Ekwo contact of the seller |
| side, counterparty, `currency` | one document each, `currency_code` |
| `contract_id` | the line's `name`: the contract's name the caller gives, its id otherwise |
| `from`, `to` | the line's `description`, an ISO 8601 interval (EN 16931 BT-154) |
| `energy_kwh`, `per_unit` | `quantity` in the unit the price is quoted per, `unit_code` of UN/ECE recommendation 20 (`WHR`, `KWH`, `MWH`, `GWH`) |
| `price` | `unit_price` |
| the counterparty's tax | `tax_code`, Ekwo's code the caller gives (`billing.tax_of()` names it) |

Each document also says what the settlement said of it: the contact of the
organisation it is with, its first start and last end, the contracts and
the lines it settles, and `amount`, the sum of the engine's amounts — what
Ekwo's untaxed total reads back once the draft is created.

**Sent once.** Every document carries a `client_ref`,
`settlement:<settlement>:<doc_type>:<contact>:<currency>`. Ekwo OS keeps a
reference once per company: the same settlement sent again returns the
drafts it already holds (`replayed: true` through its core), never a
second invoice.

```ts
import { ekwoDocumentsOfSettlement } from '@nexgen-os/ekwo-document';

const { documents, refused } = ekwoDocumentsOfSettlement({
  settlement_id,                     // where the settlement is kept
  ekwo_company_id,                   // billing.organisations
  document_date: '2026-06-01',
  lines: result.lines,               // the engine's answer
  counterparties: { [contactId]: { ekwo_contact_id, tax_code } },  // billing.contacts, billing.tax_of()
  contract_names: { [contractId]: 'Energy shared in May' },
});
// each documents[i].document is what Ekwo's create_document takes; then
// billing.record_invoice(participant, <Ekwo id>, kind, from, to, null, settlement_id)
// keeps it beside the participant.
```

Recording the draft is the `billing` module's
([`billing.record_invoice()`](../../../modules/billing/README.md)), whose
`kind` is the participant's point of view: a sale of the organisation to a
participant is that participant's `purchase`. The days of its period are
read in the participant's time zone from the instants of the document.

What it never does: compute a tax, round an amount, choose a number, a due
date or a credit note, or reach Ekwo OS. Sending the drafts is the caller's
— an agent holding both MCP servers, Ekwo's command, or its core on a
shared database.

## Refusals

A line or a document it does not write is returned in `refused`, by name,
with the indices of its lines:
`line_without_the_organisation` (neither party is the organisation: the
invoice is not its company's), `line_within_the_organisation` (both are),
`ekwo_counterparty_missing` (the contact is not linked to an Ekwo contact),
`unit_not_known` (a price per a unit of energy not in `ENERGY_UNITS`),
`total_negative` (a document whose lines sum below zero, which would be a
credit note: none of its lines is written). `decimal()` refuses a value
that is not a finite number (`ekwo_document_not_a_number`).
