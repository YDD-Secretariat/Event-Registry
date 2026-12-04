-- People repository + individual check-in. Run once in Supabase ▸ SQL Editor (after schema.sql). Safe to re-run.
-- One row per real person, shared by every programme. Each registration links to it.

create table if not exists people (
  person_id text primary key,
  full_name text not null,
  name_key text not null,                       -- lower-case words sorted A–Z, so "Ade Bola" = "Bola Ade"
  phone text not null default '',
  gender text not null default '',              -- Male / Female / '' (not recorded yet)
  age_group text not null default '',           -- 16-25, 26-35, 36-50, 51-70, 71+
  home_group text not null default '',          -- Group 1…4, AFSS Student, Others
  location text not null default '',            -- where they live / come from (visitors)
  source text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists people_key_idx on people(name_key);
create index if not exists people_phone_idx on people(phone) where phone <> '';
alter table people enable row level security;

alter table registered_people add column if not exists category text not null default 'Worker';   -- Worker / Member / Visitor
alter table registered_people add column if not exists person_id text;
alter table registered_people add column if not exists gender text not null default '';
alter table registered_people add column if not exists age_group text not null default '';
alter table registered_people add column if not exists location text not null default '';
create unique index if not exists registered_people_person_uq on registered_people(program_id, person_id) where person_id is not null;
create index if not exists registered_people_cat_idx on registered_people(program_id, category);

grant all on people to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
