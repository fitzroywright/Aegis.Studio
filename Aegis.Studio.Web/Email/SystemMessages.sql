create table if not exists studio_system_message_classifications (
    message_id uuid primary key,
    conversation_message_id uuid unique references studio_messages(id) on delete cascade,
    inapp_message_id uuid unique references studio_inapp_messages(id) on delete cascade,
    classification jsonb,
    corrected_by text,
    assigned_to text,
    resolved_at_utc timestamptz,
    resolved_by text,
    check ((conversation_message_id is null) <> (inapp_message_id is null)),
    check (message_id=coalesce(conversation_message_id,inapp_message_id))
);

-- Resolve ownership from the original message so moves and permission changes take effect immediately.
create or replace view studio_inbound_email_messages as
select m.id, c.id as thread_id, 'Conversation'::text as kind, c.workspace_id,
       c.job_id, false as is_direct, coalesce(m.author_user_name,m.author_display_name) as sender,
       coalesce(r.original_subject,c.subject) as subject, m.body, coalesce(r.received_at_utc,m.created_at_utc) as received,
       coalesce(r.internet_headers,'{}'::jsonb) as headers, m.external_message_id as internet_id
from studio_messages m join studio_conversations c on c.id=m.conversation_id
left join studio_email_intake_receipts r on r.external_message_id=m.external_message_id
where c.channel='Email' and m.external_message_id is not null and m.visibility='External'
union all
select m.id, t.id, 'Thread', case when t.scope_type='Workspace' then t.scope_id end,
       case when t.scope_type='Job' then t.scope_id end, t.scope_type='Direct', m.sender_user_name,
       m.subject, m.body, m.created_at_utc, coalesce(m.internet_headers,'{}'::jsonb), m.internet_message_id
from studio_inapp_messages m join studio_message_threads t on t.id=m.thread_id
where m.internet_message_id is not null;
