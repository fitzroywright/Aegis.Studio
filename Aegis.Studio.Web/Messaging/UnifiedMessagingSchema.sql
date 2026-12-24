create table if not exists studio_address_routes(id uuid primary key,email_address text not null,payload jsonb not null);
create unique index if not exists ux_address_routes_email on studio_address_routes(lower(email_address)) where email_address<>'';
alter table studio_inapp_messages add column if not exists send_state text not null default 'Ready';
alter table studio_inapp_messages add column if not exists subject text not null default '';
alter table studio_inapp_messages add column if not exists recipient_addresses text[] not null default '{}';
alter table studio_inapp_messages add column if not exists internet_message_id text null;
alter table studio_inapp_messages add column if not exists internet_headers jsonb not null default '{}';
alter table studio_inapp_messages add column if not exists client_request_id uuid null;
alter table studio_inapp_messages add column if not exists request_hash text null;
create unique index if not exists ux_inapp_message_request on studio_inapp_messages(lower(sender_user_name),client_request_id) where client_request_id is not null;
alter table studio_outbound_email alter column conversation_id drop not null;
alter table studio_outbound_email add column if not exists studio_thread_id uuid null references studio_message_threads(id) on delete cascade;
alter table studio_outbound_email add column if not exists studio_message_id uuid null;
alter table studio_outbound_email add column if not exists rfc_message_id text null;
alter table studio_outbound_email add column if not exists sender_mailbox text null;
create unique index if not exists ux_outbound_studio_recipient on studio_outbound_email(studio_message_id,lower(to_address),delivery_channel) where studio_message_id is not null;
create index if not exists ix_outbound_rfc_message on studio_outbound_email(rfc_message_id);
create table if not exists studio_message_deliveries(
    message_id uuid not null,recipient text not null,transport text not null,status text not null,
    destination_id uuid null,detail text null,created_at_utc timestamptz not null default now(),
    primary key(message_id,recipient,transport));
create table if not exists studio_inbound_receipts(
    provider_identity text not null,external_message_id text not null,destination_key text not null,
    message_id uuid null,status text not null,created_at_utc timestamptz not null default now(),
    primary key(provider_identity,external_message_id,destination_key));
create table if not exists studio_message_route_recipients(
    message_id uuid not null references studio_inapp_messages(id) on delete cascade,
    destination_id uuid not null,primary key(message_id,destination_id));
alter table studio_inapp_message_attachments add column if not exists source_key text null;
create unique index if not exists ux_message_attachment_source on studio_inapp_message_attachments(source_key) where source_key is not null;

alter table studio_unrouted_email add column if not exists file_attachments jsonb not null default '[]';

create table if not exists studio_whatsapp_events (
    provider_scope text not null,
    event_key text not null,
    kind text not null,
    participant text not null,
    payload jsonb,
    state text not null default 'Pending',
    attempts integer not null default 0,
    next_attempt_at timestamptz not null default now(),
    received_at timestamptz not null default now(),
    completed_at timestamptz,
    failure_code text,
    primary key (provider_scope, event_key)
);
create index if not exists ix_studio_whatsapp_events_pending
    on studio_whatsapp_events(provider_scope,next_attempt_at,received_at) where state='Pending';

create table if not exists studio_whatsapp_contacts (
    provider_scope text not null,
    participant text not null,
    conversation_id uuid not null unique references studio_conversations(id) on delete cascade,
    provider_sender text not null,
    last_inbound_at timestamptz,
    primary key (provider_scope,participant)
);

create table if not exists studio_whatsapp_messages (
    message_id uuid primary key references studio_messages(id) on delete cascade,
    provider_scope text not null,
    provider_message_id text not null,
    provider_type text not null,
    reply_to_provider_id text,
    metadata jsonb not null default '{}',
    unique(provider_scope,provider_message_id)
);

create table if not exists studio_whatsapp_dispatch (
    delivery_id uuid primary key references studio_outbound_email(id) on delete cascade,
    provider_scope text not null,
    participant text not null,
    provider_message_id text,
    status text not null,
    status_at timestamptz not null default now(),
    unique(provider_scope,provider_message_id)
);

-- Preserve conversations, receipts and queued deliveries created with the original provider namespace.
update studio_whatsapp_events set provider_scope='Meta:'||substr(provider_scope,6) where provider_scope like 'Test:%';
update studio_whatsapp_contacts set provider_scope='Meta:'||substr(provider_scope,6) where provider_scope like 'Test:%';
update studio_whatsapp_messages set provider_scope='Meta:'||substr(provider_scope,6) where provider_scope like 'Test:%';
update studio_whatsapp_dispatch set provider_scope='Meta:'||substr(provider_scope,6) where provider_scope like 'Test:%';
update studio_outbound_email
set delivery_metadata=jsonb_set(delivery_metadata,'{WhatsApp.Scope}',to_jsonb('Meta:'||substr(delivery_metadata->>'WhatsApp.Scope',6)))
where delivery_channel='WhatsApp' and delivery_metadata->>'WhatsApp.Scope' like 'Test:%';

create table if not exists studio_whatsapp_spending (
    delivery_id uuid primary key,
    provider_scope text not null,
    month date not null,
    category text not null,
    estimated_usd numeric(12,6) not null check (estimated_usd >= 0),
    reserved_usd numeric(12,6) not null check (reserved_usd >= 0),
    state text not null default 'Reserved',
    reserved_at timestamptz not null default now(),
    settled_at timestamptz null,
    provider_category text null,
    provider_pricing_type text null
);
create index if not exists ix_studio_whatsapp_spending_month on studio_whatsapp_spending(month,provider_scope,category);
create table if not exists studio_whatsapp_billing (
    provider_scope text not null,
    month date not null,
    covered_until timestamptz not null,
    actual_usd numeric(12,6) not null check (actual_usd >= 0),
    recorded_by text not null,
    recorded_at timestamptz not null default now(),
    primary key (provider_scope,month)
);

alter table studio_whatsapp_contacts add column if not exists last_free_entry_at timestamptz null;
alter table studio_whatsapp_contacts add column if not exists free_entry_until timestamptz null;
