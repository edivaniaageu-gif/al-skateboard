create extension if not exists pgcrypto;

create table if not exists public.customer_photos (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  caption text not null default '',
  image_path text not null unique,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  source text not null default 'customer' check (source in ('customer','owner')),
  consent boolean not null default false,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);

alter table public.customer_photos enable row level security;
-- O acesso é feito exclusivamente pela API do servidor usando a chave service_role.
-- Não crie políticas públicas de leitura ou gravação para esta tabela.

-- Bucket privado: somente a API do servidor pode ler ou gravar as imagens.
insert into storage.buckets (id, name, public)
values ('customer-photos', 'customer-photos', false)
on conflict (id) do update set public = false;


create table if not exists public.store_state (
  id integer primary key check (id = 1),
  products jsonb not null default '[]'::jsonb,
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.store_state enable row level security;
-- Leitura e gravação somente pela API privada do servidor (service_role).
