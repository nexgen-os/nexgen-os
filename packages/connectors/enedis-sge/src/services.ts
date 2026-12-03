// The web services of the operator's third-party gateway (SGE) this
// connector speaks, and the SOAP requests it sends. The services are the
// ones of the operator's homologation catalogue for third parties, SGE 26.11
// (November 2026): detailed measures in v3.0, and the access-to-data order
// that replaced the collection and publication order. Names, paths,
// namespaces and the order of elements follow the operator's WSDL and XSD
// files as two public clients carry them (lowatt/lowatt-enedis, GPL-3.0, and
// consometers/sge-tiers, EUPL-1.2; cited, not copied); what only the
// homologation pins down — the answers on real points, the error codes — is
// confirmed there, in this file only.

import { escapeXml } from '@nexgen-os/enedis-r6x';

export interface SgeService {
  /** The service in the operator's catalogue. */
  name: string;
  /** Its path under the base URL, `/<Service>/v<version>`. */
  path: string;
  /** The namespace of its operation element. */
  namespace: string;
  /** The operation element. */
  operation: string;
  /** The SOAPAction of the WSDL when it is not the operation's name; `''` is an empty action. */
  action?: string;
}

export const SGE_SERVICES = {
  /** A point found by its address and its holder, outside the third party's own perimeter. */
  searchPoint: {
    name: 'RecherchePoint',
    path: '/RecherchePoint/v2.0',
    namespace: 'http://www.enedis.fr/sge/b2b/services/rechercherpoint/v2.0',
    operation: 'rechercherPoint',
  },
  /** Technical and contractual data of a point: segment, subscribed power, tariff, state. */
  technicalData: {
    name: 'ConsultationDonneesTechniquesContractuelles',
    path: '/ConsultationDonneesTechniquesContractuelles/v1.0',
    namespace: 'http://www.enedis.fr/sge/b2b/services/consultationdonneestechniquescontractuelles/v1.0',
    operation: 'consulterDonneesTechniquesContractuelles',
  },
  /** Detailed measures over a few days: load curve (PA, PRI, PRC), energy, maximum power. */
  detailedMeasures: {
    name: 'ConsultationMesuresDetaillees',
    path: '/ConsultationMesuresDetaillees/v3.0',
    namespace: 'http://www.enedis.fr/sge/b2b/services/consultationmesuresdetaillees/common',
    operation: 'consulterMesuresDetailleesV3',
    action: 'http://www.enedis.fr/sge/b2b/services/consultationmesuresdetaillees/v3.0',
  },
  /**
   * The access to the data of a point ordered: the collection of its load
   * curve turned on and its recurring publication subscribed. It replaced
   * `CommandeCollectePublicationMesures`, which the operator retired.
   */
  collectionOrder: {
    name: 'CommandeServicesAccesDonnees',
    path: '/CommandeServicesAccesDonnees/v1.0',
    namespace: 'http://www.enedis.fr/sge/ws/commanderservicesaccesdonnees/v1.0',
    operation: 'commanderServicesAccesDonnees',
    action: '',
  },
} as const satisfies Record<string, SgeService>;

export const SOAP_ENVELOPE_NS = 'http://schemas.xmlsoap.org/soap/envelope/';

/** A value of an element tree: nested objects are nested elements, arrays repeat, null is left out. */
export type XmlValue = string | number | boolean | null | undefined | { [element: string]: XmlValue } | XmlValue[];

/** The elements of an object, in its key order, every text escaped. */
export function toXml(value: { [element: string]: XmlValue }): string {
  return Object.entries(value).map(([name, v]) => element(name, v)).join('');
}

function element(name: string, value: XmlValue): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((v) => element(name, v)).join('');
  if (typeof value === 'object') return `<${name}>${toXml(value)}</${name}>`;
  return `<${name}>${escapeXml(String(value))}</${name}>`;
}

/** A SOAP 1.1 envelope around the operation of a service. */
export function soapEnvelope(service: SgeService, payload: { [element: string]: XmlValue }): string {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<soapenv:Envelope xmlns:soapenv="${SOAP_ENVELOPE_NS}" xmlns:sge="${service.namespace}">`
    + '<soapenv:Header/>'
    + `<soapenv:Body><sge:${service.operation}>${toXml(payload)}</sge:${service.operation}></soapenv:Body>`
    + '</soapenv:Envelope>';
}

export type SgeDirection = 'SOUTIRAGE' | 'INJECTION';

export interface DetailedMeasuresQuery {
  pointId: string;
  /** `COURBE` a load curve, `ENERGIE` energy per day, `PMAX` maximum power per day. */
  measureType: 'COURBE' | 'ENERGIE' | 'PMAX';
  /** `PA` active power, `PRI` / `PRC` reactive power, `EA` active energy, `PMA` maximum power. */
  physicalQuantity: 'PA' | 'PRI' | 'PRC' | 'EA' | 'PMA';
  /** `YYYY-MM-DD`, the first day; `to` the day after the last. */
  from: string;
  to: string;
  direction: SgeDirection;
  /** The step of daily or monthly measures (`P1D`, `P1M`); left out for a load curve. */
  step?: 'P1D' | 'P1M';
  corrected?: boolean;
}

/** The request of detailed measures v3.0, under the customer's agreement (`cadreAcces` `ACCORD_CLIENT`). */
export function detailedMeasuresRequest(login: string, q: DetailedMeasuresQuery): string {
  return soapEnvelope(SGE_SERVICES.detailedMeasures, {
    demande: {
      initiateurLogin: login,
      pointId: q.pointId,
      mesuresTypeCode: q.measureType,
      grandeurPhysique: q.physicalQuantity,
      dateDebut: q.from,
      dateFin: q.to,
      mesuresPas: q.step,
      mesuresCorrigees: q.corrected ?? false,
      sens: q.direction,
      cadreAcces: 'ACCORD_CLIENT',
    },
  });
}

export function technicalDataRequest(login: string, pointId: string): string {
  return soapEnvelope(SGE_SERVICES.technicalData, { pointId, loginUtilisateur: login, autorisationClient: true });
}

export interface PointSearch {
  holderName: string;
  street?: string;
  postalCode?: string;
  /** The municipality in the country's own code. */
  municipalityCode?: string;
}

export function searchPointRequest(login: string, c: PointSearch): string {
  const address = c.street || c.postalCode || c.municipalityCode
    ? { numeroEtNomVoie: c.street, codePostal: c.postalCode, codeInseeCommune: c.municipalityCode }
    : undefined;
  return soapEnvelope(SGE_SERVICES.searchPoint, {
    criteres: { adresseInstallation: address, nomClientFinalOuDenominationSociale: c.holderName, rechercheHorsPerimetre: true },
    loginUtilisateur: login,
  });
}

/** Who gave the agreement, as declared to the operator: a company by its name, a person by their last name. */
export type Holder = { kind: 'company'; name: string } | { kind: 'person'; lastName: string; title?: string };

export interface CollectionOrder {
  pointId: string;
  /** The third party's contract with the operator (`connectors.config.contract_id`; not a secret). */
  contractId: string;
  /** Not sent: an access starts on the day it is ordered. Kept so that a caller of 0.6.0 still compiles. */
  from?: string;
  /** The end of the customer's agreement. */
  to: string;
  holder: Holder;
  direction: SgeDirection;
}

export function collectionOrderRequest(login: string, o: CollectionOrder): string {
  const holder = o.holder.kind === 'company'
    ? { personneMorale: { denominationSociale: o.holder.name } }
    : { personnePhysique: { civilite: o.holder.title, nom: o.holder.lastName } };
  return soapEnvelope(SGE_SERVICES.collectionOrder, {
    demande: {
      donneesGenerales: {
        pointId: o.pointId,
        initiateurLogin: login,
        contratId: o.contractId,
        dateFin: o.to,
        sens: o.direction,
        declarationAccordClient: { accord: true, ...holder },
      },
      // The load curve (`CDC`), published every day; `mesuresCorrigees` is required with it.
      servicesSouscrits: {
        serviceSouscrit: {
          typeDonnees: 'CDC',
          optionsPublication: { optionPublication: { mesuresCorrigees: false, periodiciteTransmission: 'P1D' } },
        },
      },
    },
  });
}
