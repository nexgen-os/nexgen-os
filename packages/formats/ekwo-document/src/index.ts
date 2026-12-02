// The lines of a settlement written as the draft invoices Ekwo OS creates.
//
// A settlement says, for each contract and each interval a price holds, who
// pays whom, how much energy, at what price and for what amount (the
// `settlement` result of an engine). The invoice is Ekwo OS's: it knows who
// is legally a party, the tax and the number. This library writes the lines
// in the shape Ekwo OS's `create_document` takes — its MCP tool, its
// command, its core's `createDocument()` — as drafts of the organisation's
// Ekwo company: a sale invoice to a contact the organisation sells to, a
// purchase invoice from a contact it buys from. One document per side,
// counterparty and currency; one line per contract and interval, its
// quantity in the unit the price is quoted per; and a `client_ref` made of
// the settlement and the document's key, so that sending the same
// settlement again returns the drafts Ekwo OS already holds instead of
// writing a second invoice.
//
// It reads plain shapes and writes plain shapes: no database, no network,
// no tax computed and no amount rounded. A line it cannot place is named,
// never corrected.

/** A party of a line: a contact of the organisation, or the organisation itself when `contact_id` is null. */
export interface SettlementParty {
  contact_id: string | null;
  name: string;
}

/** What a contract settles over one interval a price holds: the buyer pays the seller `amount`, in `currency`. */
export interface SettlementLine {
  contract_id: string;
  seller: SettlementParty;
  buyer: SettlementParty;
  /** The interval: start included, end excluded, ISO 8601 instants. */
  from: string;
  to: string;
  energy_kwh: number;
  /** The price per `per_unit`, in `currency`. */
  price: number;
  /** The unit of energy the price is quoted per: `W-HR`, `KiloW-HR`, `MegaW-HR`, `GigaW-HR`. */
  per_unit: string;
  /** ISO 4217. */
  currency: string;
  amount: number;
}

/** The Ekwo contact a contact of the organisation is, and the tax its lines take, by Ekwo's code. */
export interface EkwoCounterparty {
  ekwo_contact_id: string;
  /** Ekwo's tax code of the lines (`tax_code` of `create_document`); left out, Ekwo takes none. */
  tax_code?: string;
}

export interface EkwoDocumentsRequest {
  /** The settlement the lines come from, by its id where it is kept: part of every `client_ref`. */
  settlement_id: string;
  /** The Ekwo company of the organisation, which issues the sales and receives the purchases. */
  ekwo_company_id: string;
  /** The day the documents are dated, `YYYY-MM-DD`. */
  document_date: string;
  /** The day they are due, `YYYY-MM-DD`; left out, Ekwo's terms. */
  due_date?: string;
  lines: SettlementLine[];
  /** The Ekwo side of each contact a line names, keyed by the contact's id. */
  counterparties: Record<string, EkwoCounterparty>;
  /** The name a contract's lines carry on the invoice, keyed by its id; left out, the contract's id. */
  contract_names?: Record<string, string>;
}

/** A line of an Ekwo document, as `create_document` takes it. Decimals are strings, as Ekwo reads them. */
export interface EkwoDocumentLine {
  name: string;
  /** The interval billed, as an ISO 8601 interval (`<from>/<to>`): EN 16931 BT-154. */
  description: string;
  quantity: string;
  /** UN/ECE recommendation 20: `WHR`, `KWH`, `MWH`, `GWH`. */
  unit_code: string;
  unit_price: string;
  tax_code?: string;
}

/** The arguments of Ekwo OS's `create_document` for one draft. */
export interface EkwoDocument {
  company_id: string;
  doc_type: 'sale_invoice' | 'purchase_invoice';
  contact_id: string;
  document_date: string;
  due_date?: string;
  currency_code: string;
  client_ref: string;
  lines: EkwoDocumentLine[];
}

/** A draft, with what the settlement said of it: the contact of the organisation, the period, the amount the engine computed. */
export interface EkwoDocumentOfSettlement {
  document: EkwoDocument;
  /** The contact of the organisation the document is with. */
  counterparty_contact_id: string;
  /** The first start and the last end of its lines. */
  from: string;
  to: string;
  /** The sum of the engine's amounts, untaxed, in `currency_code`: what Ekwo's untaxed total reads back. */
  amount: number;
  /** The contracts its lines settle, in the order they first come. */
  contract_ids: string[];
  /** The index of each of its lines in the request. */
  settlement_lines: number[];
}

/** A line, or a document, the library does not write, with the reason by name. */
export interface EkwoDocumentRefusal {
  code:
    | 'line_without_the_organisation'
    | 'line_within_the_organisation'
    | 'ekwo_counterparty_missing'
    | 'unit_not_known'
    | 'total_negative';
  /** The indices of the lines in the request. */
  lines: number[];
  detail: string;
}

export interface EkwoDocumentsResult {
  documents: EkwoDocumentOfSettlement[];
  refused: EkwoDocumentRefusal[];
}

/** The units of energy a price is quoted per: their UN/ECE recommendation 20 code and their size in kWh. */
export const ENERGY_UNITS: Record<string, { unit_code: string; kwh: number }> = {
  'W-HR': { unit_code: 'WHR', kwh: 0.001 },
  'KiloW-HR': { unit_code: 'KWH', kwh: 1 },
  'MegaW-HR': { unit_code: 'MWH', kwh: 1_000 },
  'GigaW-HR': { unit_code: 'GWH', kwh: 1_000_000 },
};

/** A number as the decimal string Ekwo reads: no exponent, no floating-point tail beyond twelve decimals. */
export function decimal(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`ekwo_document_not_a_number: ${value}`);
  const fixed = value.toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
  return fixed === '-0' ? '0' : fixed;
}

/**
 * The drafts Ekwo OS creates from the lines of a settlement, and the lines
 * it cannot place, by name:
 *
 * - `line_without_the_organisation`: neither party is the organisation, so
 *   the invoice is not its company's;
 * - `line_within_the_organisation`: both are;
 * - `ekwo_counterparty_missing`: the contact is not linked to an Ekwo contact;
 * - `unit_not_known`: the price is quoted per a unit of energy not in
 *   `ENERGY_UNITS`;
 * - `total_negative`: a document whose lines sum below zero, which is a
 *   credit note, a choice this library does not make; none of its lines is
 *   written.
 */
export function ekwoDocumentsOfSettlement(request: EkwoDocumentsRequest): EkwoDocumentsResult {
  const refused: EkwoDocumentRefusal[] = [];
  const drafts = new Map<string, EkwoDocumentOfSettlement>();

  request.lines.forEach((line, index) => {
    const sells = line.seller.contact_id === null;
    const buys = line.buyer.contact_id === null;
    if (sells === buys) {
      refused.push(
        sells
          ? { code: 'line_within_the_organisation', lines: [index], detail: `contract ${line.contract_id}: the organisation is both seller and buyer` }
          : { code: 'line_without_the_organisation', lines: [index], detail: `contract ${line.contract_id}: ${line.seller.name} sells to ${line.buyer.name}, neither is the organisation` },
      );
      return;
    }
    const other = sells ? line.buyer : line.seller;
    const contactId = other.contact_id as string;
    const counterparty = request.counterparties[contactId];
    if (counterparty === undefined) {
      refused.push({ code: 'ekwo_counterparty_missing', lines: [index], detail: `contact ${contactId} (${other.name}) is not linked to an Ekwo contact` });
      return;
    }
    const unit = ENERGY_UNITS[line.per_unit];
    if (unit === undefined) {
      refused.push({ code: 'unit_not_known', lines: [index], detail: `contract ${line.contract_id}: a price per ${line.per_unit}` });
      return;
    }

    const docType = sells ? 'sale_invoice' : 'purchase_invoice';
    const key = `${docType}:${contactId}:${line.currency}`;
    let draft = drafts.get(key);
    if (draft === undefined) {
      draft = {
        document: {
          company_id: request.ekwo_company_id,
          doc_type: docType,
          contact_id: counterparty.ekwo_contact_id,
          document_date: request.document_date,
          ...(request.due_date === undefined ? {} : { due_date: request.due_date }),
          currency_code: line.currency,
          client_ref: `settlement:${request.settlement_id}:${key}`,
          lines: [],
        },
        counterparty_contact_id: contactId,
        from: line.from,
        to: line.to,
        amount: 0,
        contract_ids: [],
        settlement_lines: [],
      };
      drafts.set(key, draft);
    }
    draft.document.lines.push({
      name: request.contract_names?.[line.contract_id] ?? line.contract_id,
      description: `${line.from}/${line.to}`,
      quantity: decimal(line.energy_kwh / unit.kwh),
      unit_code: unit.unit_code,
      unit_price: decimal(line.price),
      ...(counterparty.tax_code === undefined ? {} : { tax_code: counterparty.tax_code }),
    });
    if (Date.parse(line.from) < Date.parse(draft.from)) draft.from = line.from;
    if (Date.parse(line.to) > Date.parse(draft.to)) draft.to = line.to;
    draft.amount += line.amount;
    if (!draft.contract_ids.includes(line.contract_id)) draft.contract_ids.push(line.contract_id);
    draft.settlement_lines.push(index);
  });

  const documents: EkwoDocumentOfSettlement[] = [];
  for (const draft of drafts.values()) {
    if (draft.amount < 0) {
      refused.push({
        code: 'total_negative',
        lines: draft.settlement_lines,
        detail: `${draft.document.doc_type} with contact ${draft.counterparty_contact_id} in ${draft.document.currency_code}: ${decimal(draft.amount)}`,
      });
      continue;
    }
    documents.push(draft);
  }
  return { documents, refused };
}
