-- Listener: client portal bridge (SPEC 6.7). Run once as the database owner,
-- after 0009. Every name is schema qualified.

begin;

-- Which portal client this Listener client sends to: the portal's client
-- slug, encrypted with this client's key like its name. Null = not linked,
-- and nothing is ever sent.
alter table listener.clients add column portal_slug_enc text;
-- Send each meeting to the portal's backstage after its summary is made.
alter table listener.clients add column portal_auto boolean not null default false;

-- When this meeting was last sent to the portal (display only).
alter table listener.meetings add column portal_sent_at timestamptz;

insert into listener.schema_migrations (version) values ('0010_portal');

commit;
