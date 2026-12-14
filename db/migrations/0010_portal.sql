-- Listener: client portal link (SPEC 6.7). Run once as the database owner,
-- after 0009. Every name is schema qualified.

begin;

-- Which portal client may read this client's meetings: the portal's client
-- slug, encrypted with this client's key like its name. Null = not linked,
-- and the portal gets nothing for this client.
alter table listener.clients add column portal_slug_enc text;

insert into listener.schema_migrations (version) values ('0010_portal');

commit;
