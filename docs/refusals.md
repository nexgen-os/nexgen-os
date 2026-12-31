# Refusals — every name the database raises

<!-- Written by `node scripts/refusals.mjs` from the migrations; `tests/refusals.test.ts` holds it equal to them. Do not edit by hand. -->

Every refusal of Nexgen OS starts with a name, in snake case and in
English, followed by what is needed to act on it
([0038](decisions/0038-everything-raises-by-name.md)). The name is the
contract: it does not change from one release to the next, and a caller
matches the name, never the sentence after it. Over the REST API the name
is the start of the `message` of the error PostgREST returns; through the
command line, the MCP server and the Python client it is the start of the
line or of the `error` they report. A named refusal is fixed, never retried
as it is.

This page lists the 344 names the schema of the core and of the modules raise, from
their migrations. "What it says" is the text after the name, `…` standing
for the value the database puts in at the time. The refusals of a format
library, a connector, an engine and the command line are named in their
own README.

- [Core](#core) — 128
- [Module `actions`](#module-actions) — 15
- [Module `battery`](#module-battery) — 5
- [Module `billing`](#module-billing) — 18
- [Module `building`](#module-building) — 13
- [Module `charging`](#module-charging) — 10
- [Module `community`](#module-community) — 13
- [Module `consumption`](#module-consumption) — 6
- [Module `energy_contracts`](#module-energy_contracts) — 18
- [Module `flexibility`](#module-flexibility) — 36
- [Module `forecast`](#module-forecast) — 11
- [Module `grid`](#module-grid) — 28
- [Module `heat`](#module-heat) — 12
- [Module `kpis`](#module-kpis) — 17
- [Module `solar`](#module-solar) — 6
- [Module `weather`](#module-weather) — 8

## Core

| Name | Raised by | What it says |
|---|---|---|
| `account_sharing_required` | `nexgen.participants_account_check()` | the account of a participant is opened, changed or closed by whoever holds shares.manage on its organisation |
| `already_member` | `nexgen.add_member()` | … is already a member of … |
| `api_key_address_refused` | `nexgen.use_api_key()` | the key … is not used from …; its owner names its networks with restrict_api_key() |
| `api_key_address_unknown` | `nexgen.use_api_key()` | the key … is used from named networks only, and this surface does not know the address of its client; use it through the MCP server over HTTP |
| `api_key_expired` | `nexgen.rotate_api_key()`, `nexgen.use_api_key()` | the key … expired on … |
| `api_key_expiry_past` | `nexgen.create_api_key()` | … is already past |
| `api_key_issuer_left` | `nexgen.use_api_key()` | the person who issued the key … is no longer a member of its organisation |
| `api_key_overlap_invalid` | `nexgen.rotate_api_key()` | the overlap is a duration of zero or more, during which the old key still works |
| `api_key_participant_outside` | `nexgen.delegate_api_key()` | the participant … is not one of the organisation the key was issued on |
| `api_key_revoked` | `nexgen.rotate_api_key()`, `nexgen.use_api_key()` | the key … was withdrawn on … |
| `api_key_rotated` | `nexgen.rotate_api_key()` | the key … was already replaced by …; rotate that one |
| `api_key_unknown` | `nexgen.delegate_api_key()`, `nexgen.restrict_api_key()`, `nexgen.revoke_api_key()`, `nexgen.rotate_api_key()`, `nexgen.use_api_key()` | no key … on an organisation you manage<br>this key was not issued by this installation |
| `api_key_without_capability` | `nexgen.create_api_key()` | name what the key may do, data.read or data.write |
| `as_of_or_horizon` | `nexgen.forecast_at()` | a forecast is read as known at a time, or at a horizon, not both |
| `attribute_type_not_applicable` | `nexgen.attributes_check()` | … does not apply to a … |
| `attribute_type_unknown` | `nexgen.attribute_value_check()`, `nexgen.parameter_of()` | … |
| `capability_not_held` | `nexgen.create_api_key()` | the issuer does not hold … |
| `checksum_required` | `nexgen.publish()` | document … has no checksum; attach the file again with its sha256 before publishing it |
| `condition_invalid` | `nexgen.condition_check()` | a condition is a JSON object<br>an attribute condition is {"attribute_type": <an attribute_types code>, "op": "=, <>, <, <=, > or >=", "value": <a number>}<br>… is a code<br>… is not a density class code<br>… is not a device_types code<br>… is not a key of a condition (project_kind, segment, device_type, density_class, attribute)<br>… is not a project_kinds code<br>… is not a segments code |
| `country_invalid` | `nexgen.join_project()` | … is not an ISO 3166-1 alpha-2 code |
| `country_is_final` | `nexgen.locate_participant()` | a place does not move to another country; the participant joins there |
| `country_required` | `nexgen.create_project()`, `nexgen.join_project()` | a place names its country<br>a project names the ISO 3166-1 alpha-2 country whose rules apply |
| `currency_edited` | `nexgen.series_check()` | series … is kept in … |
| `currency_invalid` | `nexgen.currency_units()` | … is not an ISO 4217 currency |
| `currency_not_priced` | `nexgen.series_check()` | … is not a price, its series has no currency |
| `currency_required` | `nexgen.quantity_unit()`, `nexgen.store()` | series … holds a price; name its unit in a currency (EUR-PER-MegaW-HR)<br>… is a price, kept in a currency nobody named |
| `device_day_invalid` | `nexgen.set_device_status()` | a device moves on a day that has come, not on …<br>… was installed on …, before … |
| `device_in_other_organisation` | `nexgen.series_check()` | … |
| `device_not_found` | `nexgen.derived_device_check()`, `nexgen.replace_device()`, `nexgen.retire_device()`, `nexgen.set_device_status()` | … |
| `device_retired` | `nexgen.replace_device()`, `nexgen.retire_device()`, `nexgen.set_device_status()`, `nexgen.store()` | the device of series … was removed on …<br>… was removed on … |
| `device_status_invalid` | `nexgen.set_device_status()` | a device is removed by retire_device(), which dates its removal<br>… is not a status of a device (planned, installed, in_service, out_of_service, removed)<br>… is …, and does not move to … |
| `device_type_mismatch` | `nexgen.derived_device_check()` | … is a …, not a … |
| `device_type_unknown` | `nexgen.install_device()` | … |
| `document_not_found` | `nexgen.publish()` | … |
| `event_type_unknown` | `nexgen.record_webhook_attempt()`, `nexgen.webhooks_check()` | … is not an event of event_types |
| `fill_method_unknown` | `nexgen.fill()` | … (none, zero, previous, linear) |
| `forecast_values_required` | `nexgen.series_store_check()` | series … is a forecast, its values go to forecast_values with their issue time |
| `identifier_taken` | `nexgen.add_identifier()` | … … already names an object of this organisation |
| `import_job_unknown` | `nexgen.import_job_status()` | no import job … you may follow |
| `import_line_processed` | `nexgen.import_job_lines_keep_outcome()` | line … of job … was … already<br>the participant of line … of job … is the one submitted |
| `import_lines_required` | `nexgen.submit_import_job()` | the file holds no line; one participant per line, as a JSON object |
| `import_project_required` | `nexgen.submit_import_job()` | the participants are the lines of the file, not a field of the project<br>the project every line joins is an object with at least its name and its country |
| `instant_required` | `nexgen.store()` | every value is dated |
| `invalid_geometry` | `nexgen.to_core_geometry()` | … |
| `invalid_identifier` | `nexgen.identifiers_check()`, `nexgen.meters_check()`, `nexgen.participants_region_check()`, `nexgen.regions_check()` | … is not a municipality code of …<br>… is not a valid … |
| `invalid_value` | `nexgen.attribute_value_check()` | … must be a boolean<br>… must be a number<br>… must be a string<br>… must be an integer<br>… must be at least …<br>… must be at most …<br>… must be one of … |
| `invitation_already_accepted` | `nexgen.accept_invitation()`, `nexgen.revoke_invitation()` | on …<br>on …; remove the member instead |
| `invitation_expired` | `nexgen.accept_invitation()` | on … |
| `invitation_for_other_email` | `nexgen.accept_invitation()` | the invitation was sent to another address |
| `invitation_not_found` | `nexgen.accept_invitation()`, `nexgen.revoke_invitation()` | … |
| `invitation_revoked` | `nexgen.accept_invitation()` | on … |
| `issued_at_required` | `nexgen.store()` | a forecast is stored with the time it was issued |
| `kind_unknown` | `nexgen.object_organisation()`, `nexgen.participant_of()` | … |
| `last_owner` | `nexgen.organisation_members_keep_owner()` | the organisation … would have no owner left |
| `license_required` | `nexgen.publish()` | name the licence the public receives the document under (CC-BY-4.0, ODbL-1.0…) |
| `member_not_found` | `nexgen.remove_member()`, `nexgen.set_member_role()` | … in … |
| `meter_already_open` | `nexgen.declare_meter()` | … … names an open connection point of this project |
| `meter_not_found` | `nexgen.assign_meter()` | … |
| `meter_not_open` | `nexgen.close_meter()` | … |
| `municipality_scheme_required` | `nexgen.regions_check()` | … lists municipalities and declares no municipality scheme |
| `not_a_forecast` | `nexgen.forecast_at()`, `nexgen.series_store_check()`, `nexgen.store()` | series … is …<br>series … is …, its values go to series_values<br>series … is …, its values have no issue time |
| `not_allowed` | `nexgen.create_api_key()`, `nexgen.delegate_api_key()`, `nexgen.publish()`, `nexgen.restrict_api_key()`, `nexgen.set_device_status()`, `nexgen.submit_import_job()`, `nexgen.withdraw()` | a document is published by a person who holds publications.manage on its organisation, an owner<br>a key does not change keys; its issuer does, signed in<br>a key does not issue keys; its issuer does, signed in<br>a key is issued on an organisation by a person who holds members.manage on it<br>a publication is withdrawn by a person who holds publications.manage on its organisation, an owner<br>importing into organisation … needs data.write on it<br>… is read, not changed, by this person: a device moves under the rights that change it |
| `object_in_other_organisation` | `nexgen.attach()` | … … |
| `object_not_found` | `nexgen.object_organisation()`, `nexgen.store()` | …<br>… … |
| `organisation_not_found` | `nexgen.invite_member()` | … |
| `overlapping_value` | `nexgen.attributes_check()`, `nexgen.defaults_check()` | … already has a default over that period<br>… already has a value over that period |
| `owner_required` | `nexgen.invite_member()` | only an owner offers ownership |
| `parameter_ambiguous` | `nexgen.pack_value()` | … in …: two values as specific as each other hold (… and …) |
| `parameter_missing` | `nexgen.parameter_of()` | … for …, reached … |
| `parameter_not_decided` | `nexgen.parameter_of()` | … in …: … |
| `parent_in_other_organisation` | `nexgen.parent_check()` | … |
| `parent_not_found` | `nexgen.parent_check()` | … |
| `participant_contact_in_other_organisation` | `nexgen.participants_check()` | — |
| `participant_group_carries` | `nexgen.devices_check()`, `nexgen.meters_check()`, `nexgen.participants_check()` | a group carries no meter and no device |
| `participant_has_account` | `nexgen.invitation_take()` | the participant … already has an account |
| `participant_in_other_organisation` | `nexgen.invitations_check()` | … |
| `participant_is_group` | `nexgen.locate_participant()` | a group has no place |
| `participant_not_found` | `nexgen.declare_meter()`, `nexgen.install_device()`, `nexgen.invite_participant()`, `nexgen.locate_participant()` | … |
| `participant_not_in_project` | `nexgen.leave_project()` | … |
| `participant_parent_in_other_project` | `nexgen.participants_check()` | — |
| `participant_parent_not_a_group` | `nexgen.participants_check()` | — |
| `place_invalid` | `nexgen.place_check()` | a place is a JSON object<br>identifiers is an array of {scheme, value} |
| `place_key_unknown` | `nexgen.place_check()` | … |
| `product_not_found` | `nexgen.install_device()`, `nexgen.replace_device()` | … |
| `production_on_meter` | `nexgen.series_check()` | a meter measures offtake and injection; production is a series of the device that produces |
| `project_in_other_organisation` | `nexgen.invitations_check()` | … |
| `project_kind_foreign` | `nexgen.projects_check()` | … is a frame of …, the project is in … |
| `project_kind_in_use` | `nexgen.projects_check()` | a default holds for the project kind …, which 0.4.0 removes; close it or move it to a kind that stays |
| `project_kind_unknown` | `nexgen.projects_check()` | … is not a project_kinds code |
| `project_not_found` | `nexgen.join_project()`, `nexgen.project_shares_check()` | … |
| `publication_frozen` | `nexgen.document_publications_freeze()` | a publication is kept as it was published; publish the document again for a new version |
| `publication_not_found` | `nexgen.withdraw()` | … |
| `publication_withdrawn` | `nexgen.document_publications_freeze()`, `nexgen.withdraw()` | publication … was withdrawn on … |
| `quality_unknown` | `nexgen.store()` | a quality is 0 measured, 1 estimated, 2 substituted, 3 missing, or a pack's code from 100 up |
| `quantities_differ` | `nexgen.aggregate()` | … and …; aggregate() adds up series of one quantity |
| `quantity_not_summable` | `nexgen.aggregate()` | … is combined by its … over time; aggregate() adds up energies and volumes |
| `quantity_unknown` | `nexgen.quantity_unit()`, `nexgen.series_ensure()` | … |
| `region_unknown` | `nexgen.participants_region_check()` | … is not a region the … pack lists |
| `retention_invalid` | `nexgen.series_retain()` | … for series …, an ISO 8601 duration longer than zero is expected (P3Y) |
| `rls_disabled` | `20261012200900_core_rls.sql` | nexgen.… has no row level security |
| `segment_unknown` | `nexgen.participants_check()` | … is not a segments code |
| `series_calculation_required` | `nexgen.series_ensure()`, `nexgen.store()` | a simulated series is written by a computation, or comes from a named source |
| `series_not_found` | `nexgen.series_ensure()`, `nexgen.series_for_read()`, `nexgen.store()` | the series of … … and quantity … is not readable<br>… |
| `series_read_only` | `nexgen.store()` | the caller reads series … but does not write it |
| `series_required` | `nexgen.aggregate()`, `nexgen.store()` | aggregate() adds up at least one series<br>name a series by its id, or by its object (kind and id) and quantity |
| `series_sources_overlap` | `nexgen.meter_series_once()` | … of meter … is measured on … steps from … to … by more than one of …, and each lacks steps another holds; keep one of them for these steps<br>… of … … is measured on … steps from … to … by more than one of …, and each lacks steps another holds; keep one of them for these steps |
| `series_step_mismatch` | `nexgen.series_ensure()`, `nexgen.store()` | series … takes a value every …; an instant falls between<br>the series … has a step of …, not … |
| `series_step_required` | `nexgen.coverage()` | series … is irregular, its gaps are not defined |
| `series_unit_mismatch` | `nexgen.store()` | … is not a unit of … (stored in …) |
| `series_value_kind_mismatch` | `nexgen.series_ensure()` | the series … holds … values, not … |
| `sign_in_required` | `nexgen.accept_invitation()`, `nexgen.accept_invitations()` | an invitation is accepted by the person signed in<br>invitations are taken by the person signed in |
| `source_not_redistributable` | `nexgen.publish()` | the licence of … does not allow passing on what it gives |
| `source_unknown` | `nexgen.publish()` | … |
| `step_unsupported` | `nexgen.coverage()`, `nexgen.series_step_shape()` | a step is a positive duration<br>coverage() reads series of a step under a day<br>… mixes calendar units; give a duration under a day, a number of days or a number of months |
| `time_zone_required` | `nexgen.aggregate()`, `nexgen.resample()` | a step of a day or more needs the participant's time zone<br>the series are read in … time zones (…); give the one to cut buckets in |
| `time_zone_unknown` | `nexgen.participants_check()` | … |
| `unit_incompatible` | `nexgen.convert_unit()` | … measures …, … measures … |
| `unit_unknown` | `nexgen.quantity_unit()`, `nexgen.unit_code()` | no unit … for the currency …; a country declaring it brings its units<br>… is not in the units vocabulary |
| `unknown_capability` | `nexgen.create_api_key()` | … is not a capability of this installation |
| `value_edited` | `nexgen.defaults_check()` | … from … holds …; close it with valid_to and add a row |
| `value_required` | `nexgen.store()` | a value is given, or its quality says missing (3) |
| `values_duplicated` | `nexgen.store()` | an instant is given twice in one write |
| `values_misaligned` | `nexgen.store()` | as many instants, values and qualities |
| `vocabulary_unknown` | `nexgen.is_a()` | … has no tree |
| `webhook_events_required` | `nexgen.webhooks_check()` | name the events the webhook wants, among event_types |
| `webhook_secret_required` | `nexgen.webhooks_check()` | name the signing secret in the installation's vault (secret_ref); never the secret itself |
| `webhook_unknown` | `nexgen.record_webhook_attempt()` | no webhook … whose events you may deliver |
| `webhook_url_https` | `nexgen.webhooks_check()` | a webhook posts to an https address, not … |

## Module `actions`

| Name | Raised by | What it says |
|---|---|---|
| `action_day_required` | `actions.move()` | an action is … on a day |
| `action_failure_required` | `actions.move()` | a failed action says why |
| `action_not_command` | `actions.report()` | … is a … |
| `action_not_decided` | `actions.decide()` | a recommendation is validated or dismissed, not … (…) |
| `action_not_found` | `actions.decide()`, `actions.move()`, `actions.report()` | … |
| `action_status_invalid` | `actions.actions_check()`, `actions.report()` | a command is reported once validated or launched, not …<br>an action goes proposed → validated → launched → done or failed, is dismissed, and a dismissed or failed one is restored to proposed; not … → … |
| `command_series_invalid` | `actions.actions_check()`, `actions.command()` | series … is not a setpoint or command series of a device<br>series … is not a setpoint or command series of device … |
| `condition_invalid` | `actions.templates_check()` | a template is matched against a project, which has a kind and attributes, not a … |
| `connector_in_other_organisation` | `actions.actions_check()` | … |
| `contact_in_other_organisation` | `actions.actions_check()` | … |
| `dependency_in_other_organisation` | `actions.actions_check()` | … |
| `estimate_kind_unknown` | `actions.propose()` | … is not a table of this installation |
| `project_not_found` | `actions.plan()` | … |
| `series_not_found` | `actions.command()` | … |
| `time_zone_required` | `actions.report()` | the participant of device … has no time zone |

## Module `battery`

| Name | Raised by | What it says |
|---|---|---|
| `battery_not_described` | `battery.battery_of()` | … has no row in battery.devices |
| `capacity_required` | `battery.battery_of()` | battery … has no usable capacity, nor a product that gives one |
| `device_not_found` | `battery.battery_of()` | … |
| `product_not_found` | `battery.products_check()` | … |
| `product_type_mismatch` | `battery.products_check()` | … is a …, not a battery |

## Module `billing`

| Name | Raised by | What it says |
|---|---|---|
| `contact_not_found` | `billing.contacts_attach()`, `billing.legal_identifiers()`, `billing.link_contact()`, `billing.reach_of()` | … |
| `contact_reach_conflict` | `billing.link_contact()` | email … is not what Ekwo contact … holds (…); write it in Ekwo OS first<br>phone … is not what Ekwo contact … holds (…); write it in Ekwo OS first |
| `contact_reach_held_by_ekwo` | `billing.contacts_attach()` | contact … is linked to Ekwo contact …; its email and phone are written in Ekwo OS |
| `ekwo_company_not_found` | `billing.link_organisation()` | … |
| `ekwo_contact_not_found` | `billing.link_contact()` | … |
| `ekwo_invoice_not_found` | `billing.record_invoice()` | … |
| `ekwo_remote_not_supported` | `billing.verify_remote_invoice()` | … (this module does not reach an Ekwo OS on another database) |
| `ekwo_tax_not_found` | `billing.tax_of()` | Ekwo company … holds no tax … |
| `ekwo_tax_not_in_force` | `billing.tax_of()` | tax … of Ekwo company … on … |
| `invoice_already_recorded` | `billing.record_invoice()` | … |
| `invoice_tax_mismatch` | `billing.record_invoice()` | a line of Ekwo invoice … is not taxed by …, the tax of participant … |
| `kind_unknown` | `billing.legal_identifiers()` | … (an organisation or a contact) |
| `legal_identifier_conflict` | `billing.link_organisation()` | … … (ISO 6523 …) is not what Ekwo company … holds; write it in Ekwo OS first |
| `organisation_not_found` | `billing.legal_identifiers()`, `billing.link_organisation()` | … |
| `parent_in_other_organisation` | `billing.invoices_check()` | counterparty_participant_id |
| `participant_contact_missing` | `billing.record_invoice()` | … |
| `participant_not_found` | `billing.invoices_check()`, `billing.record_invoice()`, `billing.tax_of()` | … |
| `tax_code_missing` | `billing.tax_of()` | no … for participant … |

## Module `building`

| Name | Raised by | What it says |
|---|---|---|
| `already_imported` | `building.add_model()` | file … is model … of this organisation |
| `building_not_found` | `building.add_space()`, `building.transmission_heat_loss()` | … |
| `building_site_of_other_participant` | `building.buildings_check()` | the ground is another participant's |
| `crs_unknown` | `building.add_model()` | EPSG:… is not in spatial_ref_sys |
| `model_host_kind` | `building.add_model()` | a model is of a building or of a ground (a site) |
| `model_not_found` | `building.model_to_world()` | … |
| `model_origin_required` | `building.add_model()` | a model is placed by the point its (0, 0, 0) lands on |
| `orientation_unknown` | `building.add_surface()` | give an azimuth and a tilt, or a 3D polygon of the face |
| `participant_not_found` | `building.add_building()`, `building.add_site()` | … |
| `space_cycle` | `building.spaces_check()` | … would contain itself |
| `space_outside_building` | `building.spaces_check()` | … is in another building than … |
| `surface_host_kind` | `building.add_surface()` | a surface is on a building or on the ground (a site) |
| `weather_module_required` | `building.heating_need()` | the degree-days of a heating need are read by the weather module |

## Module `charging`

| Name | Raised by | What it says |
|---|---|---|
| `charger_not_described` | `charging.limit()`, `charging.record()` | … has no row in charging.devices |
| `connector_unknown` | `charging.limit()`, `charging.record()` | charger … has no EVSE …<br>charger … has no EVSE … connector … |
| `meter_of_other_participant` | `charging.devices_check()` | meter … is not a meter of the participant of charger … |
| `module_required` | `charging.limit()` | a charging profile is a command of the actions module, which is not installed |
| `profile_not_found` | `charging.report()` | action … carries no charging profile |
| `rate_unit_invalid` | `charging.limit()` | a charging profile limits in W or A, not … |
| `schedule_periods_invalid` | `charging.limit()` | periods start at 0 s and grow, each with a limit of 0 or more |
| `schedule_periods_required` | `charging.limit()` | a charging profile has at least one period |
| `session_start_required` | `charging.record()` | transaction … is not known yet and the message does not say when it started |
| `transaction_id_required` | `charging.record()` | a session is recorded by the transaction id of its source |

## Module `community`

| Name | Raised by | What it says |
|---|---|---|
| `consent_already_closed` | `community.revoke_consent()` | … ended at … |
| `consent_already_given` | `community.consents_check()` | … already holds a … consent over that period |
| `consent_not_found` | `community.revoke_consent()` | … |
| `consent_purpose_unknown` | `community.give_consent()` | … |
| `consent_revoked_before_given` | `community.revoke_consent()` | … was given at … |
| `document_of_other_object` | `community.consents_check()` | the signed text of a consent is a document of its participant |
| `participant_not_found` | `community.consents_check()` | … |
| `participants_missing` | `community.check_perimeter()` | the project has no participant taking part on … |
| `perimeter_rule_differs` | `community.check_perimeter()` | the places of the participants give … and … |
| `perimeter_rule_unknown` | `community.check_perimeter()` | … |
| `producer_missing` | `community.check_perimeter()` | the project has no producer on … |
| `project_not_found` | `community.check_perimeter()`, `community.check_power()` | … |
| `settlement_not_found` | `community.settlement_share()` | … |

## Module `consumption`

| Name | Raised by | What it says |
|---|---|---|
| `day_shape_invalid` | `consumption.load_profiles_check()` | … of … needs … weights, none negative |
| `day_type_unknown` | `consumption.load_profiles_check()` | … in …; day types are weekday, saturday and sunday |
| `device_type_unknown` | `consumption.recognise_device()` | … |
| `invalid_value` | `consumption.recognise_device()` | a confidence is between 0 and 1, not … |
| `participant_not_found` | `consumption.recognise_device()` | … |
| `source_unknown` | `consumption.recognise_device()` | … |

## Module `energy_contracts`

| Name | Raised by | What it says |
|---|---|---|
| `allocated_power_not_counted` | `energy_contracts.contracts_check()` | a … contract does not count an allocated power |
| `allocated_power_required` | `energy_contracts.contracts_check()` | an allocated_power contract names the power it is allocated |
| `component_not_priced` | `energy_contracts.price_signals_check()` | … is not a price |
| `contact_of_other_organisation` | `energy_contracts.contracts_check()` | contact … is not of the organisation of participant … |
| `contract_not_found` | `energy_contracts.price_at()`, `energy_contracts.price_signals_check()` | … |
| `counterparty_is_participant` | `energy_contracts.contracts_check()` | participant … cannot be its own counterparty |
| `counterparty_of_other_project` | `energy_contracts.contracts_check()` | participant … is not of the project of participant … |
| `currency_edited` | `energy_contracts.contracts_check()` | the prices of contract … count in … |
| `currency_mismatch` | `energy_contracts.price_signals_check()` | series … counts in …, contract … in … |
| `currency_required` | `energy_contracts.contracts_check()` | participant … has no country whose currency the contract counts in; name it |
| `document_of_other_organisation` | `energy_contracts.contracts_check()` | document … is not of the organisation of participant … |
| `flow_not_of_kind` | `energy_contracts.contracts_check()` | a … contract prices …, not … |
| `index_of_other_quantity` | `energy_contracts.price_signals_check()` | series … is a …, the signal a … |
| `index_value_missing` | `energy_contracts.price_at()` | series … has no value at … |
| `meter_of_other_participant` | `energy_contracts.contracts_check()` | meter … is not carried by participant … |
| `overlapping_value` | `energy_contracts.price_signals_check()` | contract … already has a … over that period |
| `participant_not_found` | `energy_contracts.contracts_check()` | … |
| `series_of_other_organisation` | `energy_contracts.price_signals_check()` | series … is not of the organisation of contract … |

## Module `flexibility`

| Name | Raised by | What it says |
|---|---|---|
| `activation_duration_invalid` | `flexibility.activate()` | … outside … to … |
| `activation_not_found` | `flexibility.settle()` | … |
| `activation_notice_short` | `flexibility.activate()` | … asked at … to start at …, it needs … notice |
| `activation_outside_offer` | `flexibility.activations_offer()` | … … from … to … on …, the offer is … from … to … |
| `activation_outside_participation` | `flexibility.activations_offer()` | … is no longer held by the participant that offers …, the activation runs from … to …<br>… takes part from … to …, the activation runs from … to … |
| `activation_period_invalid` | `flexibility.activate()`, `flexibility.activate_offer()` | from … to … |
| `activation_power_invalid` | `flexibility.activate()`, `flexibility.activate_offer()`, `flexibility.activations_offer()`, `flexibility.activations_power()` | … kW asked … of … from … to …, … kW already asked of the … kW it can give<br>… kW asked, the devices of offer … that take part can give … kW …<br>… kW asked, the offer … allows … kW of …<br>… kW asked, … kW … at most |
| `activation_step_invalid` | `flexibility.activate()`, `flexibility.activate_offer()` | … kW is not a multiple of … kW<br>… kW of the … kW asked of offer … fall between the steps of its devices |
| `baseline_method_unknown` | `flexibility.monthly()`, `flexibility.offer_delivery()`, `flexibility.offer_delivery_intervals()`, `flexibility.offer_shares()`, `flexibility.offers_monthly()`, `flexibility.offers_monthly_shares()`, `flexibility.settle()` | … |
| `baseline_values_required` | `flexibility.settle()` | no value of … from … to …<br>no whole value of … from … to … |
| `delivery_series_required` | `flexibility.settle()` | … is a … … series of a …, not a measured power or energy of the device or of a meter of its participant |
| `delivery_values_required` | `flexibility.settle()` | … of … intervals of … have a value from … to …<br>… of … intervals of … have a whole value from … to … |
| `device_not_flexible` | `flexibility.activate()`, `flexibility.device_asked_kwh()`, `flexibility.monthly()` | … has no row in flexibility.devices |
| `device_not_found` | `flexibility.device_cost()`, `flexibility.devices_organisation()` | … |
| `device_retired` | `flexibility.activate()` | … was removed on … |
| `direction_invalid` | `flexibility.activate()`, `flexibility.device_asked_kwh()`, `flexibility.device_cost()` | … |
| `household_limit_exceeded` | `flexibility.activations_household()`, `flexibility.activations_power()` | … kW asked … of … from … to …, its household allows … kW<br>… kW asked … of … from … to …, … kW already asked of the … kW its household allows |
| `module_required` | `flexibility.activate()`, `flexibility.device_cost()` | an activation is a command of the actions module, which is not installed<br>the cost of flexibility reads the price of the household as the kpis module does, which is not installed |
| `not_allowed` | `flexibility.activate_offer()`, `flexibility.offer_cost()` | an order on offer … is asked with data.write or flexibility.order<br>an order on offer … split by merit order reads the prices of its households, with data.read<br>the cost of offer … reads the prices of its households, with data.read |
| `offer_capacity_undecided` | `flexibility.activate_offer()` | a device of offer … says neither what it can give … nor what the offer allows of it<br>a device of offer … says neither what it can give …, nor what the offer allows of it, nor what its household allows |
| `offer_device_foreign` | `flexibility.offer_devices_check()` | … is not a device of the participant of offer …<br>… is not a device of the participant of offer … nor of a participant it groups |
| `offer_direction_invalid` | `flexibility.offers_check()` | … buys …, the offer is … |
| `offer_not_accepted` | `flexibility.activate_offer()`, `flexibility.activations_offer()` | … is … |
| `offer_not_found` | `flexibility.activate_offer()`, `flexibility.offer_capacity()`, `flexibility.offer_delivery()`, `flexibility.offer_device_buckets()`, `flexibility.offer_forecast()`, `flexibility.offer_read()`, `flexibility.offer_shares()` | … |
| `offer_not_prequalified` | `flexibility.activations_prequalified()`, `flexibility.offers_check()` | … kW asked of offer … from … to …, … kW already asked, the participant is prequalified for … kW<br>… kW offered … on … from … to …, the participant is prequalified for … kW |
| `offer_product_country` | `flexibility.offer_devices_check()`, `flexibility.offers_check()` | … is a product of …, the device … is in …<br>… is a product of …, the participant is in … |
| `offer_volume_exceeded` | `flexibility.activate_offer()`, `flexibility.activations_offer()` | … kW asked of offer … from … to …, … kW already asked of the … kW it offers |
| `offer_volume_invalid` | `flexibility.offers_check()` | … kW offered, … asks … kW at least |
| `participant_not_found` | `flexibility.offers_monthly()`, `flexibility.offers_monthly_intervals()`, `flexibility.offers_monthly_shares()` | … |
| `period_invalid` | `flexibility.device_cost()`, `flexibility.monthly()`, `flexibility.offers_monthly()`, `flexibility.offers_monthly_intervals()`, `flexibility.offers_monthly_shares()` | from … to … |
| `production_series_required` | `flexibility.power_down_available()` | … is a … series<br>… is … of a … |
| `series_not_found` | `flexibility.power_down_available()`, `flexibility.settle()` | … |
| `series_step_too_long` | `flexibility.power_down_available()`, `flexibility.settle()` | series … is kept by …, which says nothing of the power within; ask a step of … or more<br>series … is kept by …, which says nothing of the power within; settle by a step of … or more |
| `split_method_unknown` | `flexibility.activate_offer()` | …, an order is split pro_rata or by merit_order<br>…, an order is split pro_rata, by merit_order or least_asked |
| `step_unsupported` | `flexibility.device_cost()`, `flexibility.offer_cost()`, `flexibility.offer_device_buckets()`, `flexibility.offer_forecast()`, `flexibility.offer_intervals_by_type()`, `flexibility.power_down_available()`, `flexibility.settle()` | …<br>… does not divide the activation from … to …<br>… does not divide the period from … to …<br>… does not divide the window of offer … from … to … |
| `time_zone_required` | `flexibility.activations_offer()`, `flexibility.device_cost()`, `flexibility.monthly()`, `flexibility.offers_monthly()`, `flexibility.offers_monthly_intervals()`, `flexibility.offers_monthly_shares()`, `flexibility.participation_gaps()` | the day the cost of device … is read over is cut in the time zone of its participant<br>the months of … are cut in the time zone of its participant<br>… has a period and no time zone |

## Module `forecast`

| Name | Raised by | What it says |
|---|---|---|
| `forecast_not_found` | `forecast.accuracy()`, `forecast.issue()` | … |
| `forecast_not_issued` | `forecast.accuracy()` | … has no issue yet |
| `history_required` | `forecast.issue()` | series … has no value observed in the … before …<br>series … has no value one season before the instants ahead of … |
| `history_too_short` | `forecast.forecasts_check()` | a history of … reads less than one season of … |
| `season_not_whole_steps` | `forecast.forecasts_check()` | a season of … is not a whole number of steps of … |
| `season_required` | `forecast.forecasts_check()` | … repeats a season; give one (1 day, 7 days) |
| `season_unexpected` | `forecast.forecasts_check()` | … repeats no season |
| `series_kind_unsupported` | `forecast.issue()` | series … is …; a forecast continues a measured or simulated series |
| `series_not_found` | `forecast.issue()` | … |
| `step_required` | `forecast.issue()` | series … has no step of fixed length; a forecast continues a regular series |
| `value_kind_unsupported` | `forecast.issue()` | series … is a cumulative register; forecast its amount per interval |

## Module `grid`

| Name | Raised by | What it says |
|---|---|---|
| `connector_not_found` | `grid.authorise_reading()` | … |
| `device_not_found` | `grid.support_contracts_check()` | … |
| `document_of_other_object` | `grid.mandates_check()` | the signed copy of a mandate is a document of its meter |
| `grid_operator_not_found` | `grid.operator_of()` | no operator of … says it runs meter … (identifier …, …) |
| `grid_operator_unknown` | `grid.connect_to_operator()` | … |
| `invalid_duration` | `grid.authorise_reading()` | … is not an ISO 8601 duration |
| `mandate_already_decided` | `grid.decide_mandate()` | … is … |
| `mandate_expired` | `grid.authorise_reading()` | … reads under mandate and the mandates of meter … ended, expired or were revoked by … |
| `mandate_missing` | `grid.authorise_reading()` | … reads under mandate and meter … has no approved mandate in force on … |
| `mandate_not_approved` | `grid.revoke_mandate()` | … is … |
| `mandate_not_found` | `grid.decide_mandate()`, `grid.revoke_mandate()` | … |
| `mandate_scope` | `grid.authorise_reading()` | the mandates of meter … in force on … do not cover … from … to … at a step of … |
| `meter_not_found` | `grid.authorise_reading()`, `grid.connect_to_operator()`, `grid.mandates_check()`, `grid.meters_check()`, `grid.operator_of()`, `grid.request_mandate()` | … |
| `object_in_other_organisation` | `grid.authorise_reading()`, `grid.market_parties_check()` | contact …<br>meter … |
| `overlapping_value` | `grid.support_contracts_check()` | device … already has a support contract over that period |
| `participant_not_found` | `grid.substation_of()` | … |
| `price_series_required` | `grid.injection_revenue()` | … stops at negative prices; give the market price series of its zone |
| `rated_power_required` | `grid.injection_revenue()` | … stops at negative prices from … kW, and the rated power of device … is not known |
| `series_incomplete` | `grid.injection_revenue()` | injection register … was not read from … to …, and the price is negative, or unknown, in a part of it; whether device … injected then is not known<br>injection register … was not read from … to …, past an edge of the period; what device … injected within it is not known<br>price series … has no value in … of the hours device … injects in; whether it must stop then is not known |
| `series_step_too_long` | `grid.injection_revenue()` | injection series … is kept by …, which says nothing of its hours; whether device … injects at a negative price is not known |
| `substation_not_found` | `grid.connect_to_operator()` | … |
| `substation_of_other_operator` | `grid.connect_to_operator()` | … is run by …, not … |
| `substations_differ` | `grid.substation_of()` | the meters of participant … sit downstream of … substations |
| `support_changes_in_period` | `grid.injection_revenue()` | the support of device … is not the same on … and on …; price each period apart |
| `support_formula_not_priced` | `grid.injection_revenue()` | … pays no price per MWh injected |
| `support_not_eligible` | `grid.support_contracts_check()` | … is a …, … supports …<br>… of … kW, … supports … to … kW |
| `support_not_found` | `grid.injection_revenue()` | device … has no support contract on … |
| `support_scheme_of_other_country` | `grid.support_contracts_check()` | … is a scheme of …, the device is in … |

## Module `heat`

| Name | Raised by | What it says |
|---|---|---|
| `cost_invalid` | `heat.levelised_cost()` | investment …, fixed cost … and energy cost … are amounts of zero or more |
| `delivered_invalid` | `heat.levelised_cost()` | … kWh delivered a year; a cost per MWh needs heat delivered |
| `device_not_found` | `heat.devices_organisation()`, `heat.seasonal_performance()` | … |
| `discount_rate_invalid` | `heat.levelised_cost()` | … is not a yearly rate in [0, 1) |
| `efficiency_invalid` | `heat.carnot_cop()` | … is not a second-law efficiency in (0, 1] |
| `lifetime_invalid` | `heat.levelised_cost()` | … is not a lifetime of one year or more |
| `method_unknown` | `heat.balance()` | … |
| `network_not_found` | `heat.balance()`, `heat.balances_network()`, `heat.network_devices()`, `heat.network_participants_check()` | … |
| `participant_not_found` | `heat.energy_reuse_factor()`, `heat.recovered_heat()` | … |
| `participant_outside_project` | `heat.network_participants_check()` | … is not a participant of the project of network … |
| `period_invalid` | `heat.balance()`, `heat.energy_reuse_factor()`, `heat.recovered_heat()`, `heat.seasonal_performance()` | […, …) |
| `temperatures_invalid` | `heat.carnot_cop()` | a heat pump lifts heat from … °C to a warmer sink, not to … °C |

## Module `kpis`

| Name | Raised by | What it says |
|---|---|---|
| `attribute_type_unknown` | `kpis.indicators_check()` | … (variable … of …)<br>… of … reads by segment an attribute type that does not exist |
| `formula_invalid` | `kpis.compile()` | a formula is required<br>… has an unbalanced (<br>… has an unbalanced …<br>… is not part of a formula (…)<br>… leaves … values<br>… misses an operand |
| `function_unknown` | `kpis.compile()` | … in …; a formula knows min, max and abs |
| `indicator_not_applicable` | `kpis.measure()`, `kpis.portfolio()` | … applies to …, not to a …<br>… is not computed for a project |
| `indicator_unknown` | `kpis.measure()`, `kpis.portfolio()`, `kpis.templates_check()` | …<br>… (template …) |
| `object_not_found` | `kpis.measure()` | … … |
| `period_invalid` | `kpis.measure()` | a period ends after it starts |
| `prices_required` | `kpis.measure()` | no … series of … …, its parents or its organisation (variable … of …)<br>no … series of … …, its parents or its organisation holds a value in the period (variable … of …) |
| `quantity_unknown` | `kpis.measure()` | … (variable … of …) |
| `segment_unknown` | `kpis.indicators_check()` | … of … names a segment that is not a segments code |
| `series_not_found` | `kpis.measure()` | no … series of … on … … (variable … of …) |
| `series_step_too_long` | `kpis.measure()` | … is read by … and a series of … … is kept by …, which says nothing of what is within (variable … of …) |
| `template_unknown` | `kpis.report()` | … |
| `time_zone_required` | `kpis.measure()` | a granularity of a day or more needs the time zone of the object's participants |
| `variable_invalid` | `kpis.indicators_check()` | the otherwise formulas of … read each other in a circle<br>… of … combines by sum, mean, max or min a quantity read on a step<br>… of … is not a variable name<br>… of … reads a parameter, and by segment another, {"<segment>": "<attribute type>"}<br>… of … reads a quantity or a parameter<br>… of … reads a quantity, and otherwise a formula over the other variables<br>… of … reads measured, simulated or forecast series<br>… of … weights a quantity by the series of a price, {"quantity": …}<br>… of … weights by a series, and without it a formula over the other variables |
| `variable_missing` | `kpis.evaluate()` | … |
| `variable_unknown` | `kpis.compile()` | … in …; declare it in variables |

## Module `solar`

| Name | Raised by | What it says |
|---|---|---|
| `estimate_not_found` | `solar.estimate_child_check()` | … |
| `participant_not_found` | `solar.create_variant()` | … |
| `power_from_arrays` | `solar.devices_power()`, `solar.devices_power_check()` | the power of this PV system is the … kWp of its arrays; change its arrays<br>the power of … is the … kWp its PV system describes; change its arrays or its kwp_dc |
| `product_not_found` | `solar.product_check()` | … |
| `product_type_mismatch` | `solar.product_check()` | … is a …, not a … |
| `variant_not_found` | `solar.create_variant()` | … |

## Module `weather`

| Name | Raised by | What it says |
|---|---|---|
| `base_required` | `weather.degree_days()` | a degree-day is counted against a base temperature |
| `degree_day_kind_unknown` | `weather.degree_days()` | … (heating or cooling) |
| `participant_not_found` | `weather.point_for()`, `weather.source_for()` | … |
| `participant_without_position` | `weather.point_for()` | … |
| `series_not_found` | `weather.degree_days()` | … |
| `temperature_required` | `weather.degree_days()` | series … holds … |
| `time_zone_unknown` | `weather.points_check_time_zone()` | … |
| `weather_source_unknown` | `weather.point_for()`, `weather.source_for()` | no weather source for … at participant …<br>… is not a weather source |
