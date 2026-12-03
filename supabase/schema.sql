-- Event Registry — Supabase (Postgres) schema.
-- Run once in Supabase ▸ SQL Editor. Safe to re-run (IF NOT EXISTS everywhere).
-- Tables mirror the workbook sheets one-to-one so import/export stays lossless.

create table if not exists programs (
  id text primary key,
  name text not null,
  tagline text default '',
  status text not null default 'Active',
  groups text default '',                 -- comma-separated, exactly as in the Programs sheet
  other_group text default '',
  visitors_in_members boolean default false,
  mod_schools boolean default false, mod_members boolean default false, mod_visitors boolean default false,
  mod_workers_bulk boolean default false, mod_individuals boolean default false, mod_uploads boolean default false,
  member_label text default 'Members', worker_label text default 'Workers', school_label text default 'School',
  student_label text default 'Students', group_label text default 'Group',
  station_hint text default 'e.g. Desk 3', accent text default '#4f46e5'
);

create table if not exists worker_roster (
  roster_id text primary key,
  program_id text not null references programs(id) on delete cascade,
  full_name text not null,
  station text default '', phone text default '', details text default '',
  sort_order bigint generated always as identity
);
create index if not exists worker_roster_program_idx on worker_roster(program_id);

create table if not exists registered_people (
  registration_id text primary key,
  program_id text not null references programs(id) on delete cascade,
  roster_row_id text not null,
  full_name text not null, station text default '', phone text default '',
  other_details jsonb default '{}'::jsonb,
  registered_at timestamptz not null default now(),
  submitted_by text default '', request_id text
);
create unique index if not exists registered_people_roster_uq  on registered_people(program_id, roster_row_id);
create unique index if not exists registered_people_request_uq on registered_people(program_id, request_id) where request_id is not null and request_id <> '';

create table if not exists schools (
  school_id text primary key,
  program_id text not null references programs(id) on delete cascade,
  school_name text not null, normalized_name text default '', location text default '',
  coordinator_name text default '', coordinator_phone text default '', coordinator_location text default '',
  male int not null default 0, female int not null default 0,
  total int generated always as (male + female) stored,
  station text default '', created_at timestamptz not null default now(),
  photo_folder_url text default '', photo_count int not null default 0, request_id text
);
create index if not exists schools_program_idx on schools(program_id);
create unique index if not exists schools_request_uq on schools(program_id, request_id) where request_id is not null and request_id <> '';

create table if not exists bulk_registrations (
  entry_id text primary key,
  program_id text not null references programs(id) on delete cascade,
  grp text not null, category text default 'Members',
  male int not null default 0, female int not null default 0,
  count int generated always as (male + female) stored,
  station text default '', submitted_by text default '',
  registered_at timestamptz not null default now(), request_id text
);
create index if not exists bulk_program_idx on bulk_registrations(program_id);
create unique index if not exists bulk_request_uq on bulk_registrations(program_id, request_id) where request_id is not null and request_id <> '';

create table if not exists worker_bulk (
  entry_id text primary key,
  program_id text not null references programs(id) on delete cascade,
  male int not null default 0, female int not null default 0,
  total int generated always as (male + female) stored,
  station text default '', submitted_by text default '',
  registered_at timestamptz not null default now(), request_id text
);
create index if not exists wbulk_program_idx on worker_bulk(program_id);
create unique index if not exists wbulk_request_uq on worker_bulk(program_id, request_id) where request_id is not null and request_id <> '';

create table if not exists visitor_registrations (
  entry_id text primary key,
  program_id text not null references programs(id) on delete cascade,
  category text default 'Visitors',
  male int not null default 0, female int not null default 0,
  total int generated always as (male + female) stored,
  notes text default '', station text default '',
  registered_at timestamptz not null default now(), request_id text
);
create index if not exists visitors_program_idx on visitor_registrations(program_id);
create unique index if not exists visitors_request_uq on visitor_registrations(program_id, request_id) where request_id is not null and request_id <> '';

create table if not exists activity_log (
  id bigint generated always as identity primary key,
  program_id text not null references programs(id) on delete cascade,
  logged_at timestamptz not null default now(),
  station text default '', action text not null, details text default ''
);
create index if not exists activity_program_idx on activity_log(program_id, logged_at desc);

-- Lock the tables down: only the server (service-role key) can touch them.
-- The browser never talks to Supabase directly, so no policies are created on purpose.
alter table programs enable row level security;
alter table worker_roster enable row level security;
alter table registered_people enable row level security;
alter table schools enable row level security;
alter table bulk_registrations enable row level security;
alter table worker_bulk enable row level security;
alter table visitor_registrations enable row level security;
alter table activity_log enable row level security;

-- Private bucket for attendance-sheet photos.
insert into storage.buckets (id, name, public) values ('attendance-sheets', 'attendance-sheets', false)
on conflict (id) do nothing;

-- Newer Supabase projects don't auto-grant on tables made in the SQL Editor; the server (service_role) needs access.
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;

-- School directory: the master list of schools for a programme. Registrants pick from it (type-ahead) on the school page.
create table if not exists school_directory (
  id bigint generated always as identity primary key,
  program_id text not null references programs(id) on delete cascade,
  school_name text not null,
  normalized_name text not null,
  expected_count int not null default 0
);
create unique index if not exists school_directory_uq on school_directory(program_id, normalized_name);
alter table school_directory enable row level security;
grant all on school_directory to service_role;
grant all on all sequences in schema public to service_role;
