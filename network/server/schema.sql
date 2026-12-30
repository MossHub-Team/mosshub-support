CREATE TABLE identity_users(id uuid primary key default gen_random_uuid(),access_status text not null default 'active',authz_version bigint not null default 1,tokens_valid_after timestamptz);
CREATE TABLE identity_external(issuer text,subject text,user_id uuid REFERENCES identity_users,email_norm text NOT NULL UNIQUE,primary key(issuer,subject));
CREATE TABLE identity_legacy_links(module_id text,legacy_user_id text,user_id uuid REFERENCES identity_users,primary key(module_id,legacy_user_id),unique(module_id,user_id));
CREATE TABLE identity_sessions(token_hash text primary key,user_id uuid references identity_users,issuer text,subject text,sid text,auth_time timestamptz,expires_at timestamptz,authz_version bigint,oidc_refresh_cipher text,oidc_refresh_after timestamptz,client_kind text,oidc_client_kind text,login_ip text,login_time_zone text,login_method text,login_device_id text,desktop_login_proof text,revoked_at timestamptz);
CREATE TABLE identity_logout_events(issuer text,closed_sid text,primary key(issuer,closed_sid));
CREATE SEQUENCE identity_eco_generation;
CREATE TABLE identity_sync_net_bindings(instance text primary key);
CREATE TABLE identity_eco_cards(id uuid primary key,owner_id uuid,device_id uuid,category text,status text,version int,generation bigint,free boolean,network_default boolean,network_approved boolean);
CREATE TABLE identity_eco_live(user_id uuid,device_id uuid,instance text primary key,epoch bigint,hello jsonb);

CREATE UNLOGGED TABLE identity_eco_rooms (
 id text PRIMARY KEY,
 caller text NOT NULL,
 callee text NOT NULL,
 operator text,
 route_revision bigint,
 use_code text NOT NULL,
 grant_id bigint NOT NULL,
 offer jsonb,
 answer jsonb,
 closed boolean NOT NULL DEFAULT false,
 admit_until timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 CHECK(caller<>callee),
 CHECK((operator IS NULL)=(route_revision IS NULL))
);
CREATE INDEX identity_eco_rooms_caller ON identity_eco_rooms(caller,expires_at);
CREATE INDEX identity_eco_rooms_callee ON identity_eco_rooms(callee,expires_at);
CREATE INDEX identity_eco_rooms_operator ON identity_eco_rooms(operator,expires_at) WHERE operator IS NOT NULL;
CREATE INDEX identity_eco_rooms_due ON identity_eco_rooms(expires_at);
-- Only the invitation and temporary WebRTC negotiation live here.
CREATE TABLE support_agents (
    user_id uuid PRIMARY KEY REFERENCES identity_users(id) ON DELETE CASCADE,
    granted_by uuid NOT NULL REFERENCES identity_users(id),
    granted_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE support_presence (
    user_id uuid PRIMARY KEY REFERENCES identity_users(id) ON DELETE CASCADE,
    seen_at timestamptz NOT NULL DEFAULT now(),
    next_invite timestamptz
);
CREATE TABLE support_rooms (
    id uuid PRIMARY KEY,
    customer uuid UNIQUE NOT NULL REFERENCES identity_users(id) ON DELETE CASCADE,
    agent uuid UNIQUE NOT NULL REFERENCES identity_users(id) ON DELETE CASCADE,
    customer_device text NOT NULL DEFAULT '',
    agent_device text NOT NULL CHECK (agent_device <> ''),
    agent_name text NOT NULL,
    email_check text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    accepted_at timestamptz,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '2 minutes',
    customer_seen timestamptz NOT NULL DEFAULT now(),
    agent_seen timestamptz NOT NULL DEFAULT now(),
    generation integer NOT NULL DEFAULT 1,
    offer text NOT NULL DEFAULT '',
    answer text NOT NULL DEFAULT '',
    accept_trace text NOT NULL DEFAULT '',
    answer_trace text NOT NULL DEFAULT '',
    diagnostic_trace text NOT NULL DEFAULT replace(gen_random_uuid()::text,'-',''),
    CHECK (customer <> agent),
    CHECK ((accepted_at IS NULL AND customer_device = '' AND email_check <> '')
        OR (accepted_at IS NOT NULL AND customer_device <> '' AND email_check = ''))
);
CREATE INDEX support_rooms_expiry ON support_rooms(expires_at);
CREATE INDEX support_presence_seen ON support_presence(seen_at);
-- Negotiation survives a daemon restart with the accepted room. Neither an
-- invitation seen on another PC nor a short network lease grants any tools.
ALTER TABLE support_rooms
 ADD COLUMN customer_mossnet boolean NOT NULL DEFAULT false,
 ADD COLUMN agent_mossnet boolean NOT NULL DEFAULT false;

-- These installations have no membership in identity_sync_devices. Each
-- registration is tied to one role, one generation and one active login.
CREATE UNLOGGED TABLE support_net_endpoints (
 room_id uuid NOT NULL REFERENCES support_rooms(id) ON DELETE CASCADE,
 staff boolean NOT NULL,
 generation integer NOT NULL CHECK (generation > 0),
 session_id text NOT NULL REFERENCES identity_sessions(token_hash) ON DELETE CASCADE,
 installation text NOT NULL CHECK (installation <> ''),
 handle text NOT NULL,
 incarnation uuid NOT NULL DEFAULT gen_random_uuid(),
 instance text UNIQUE,
 epoch bigint NOT NULL DEFAULT 0,
 grant_id bigint NOT NULL DEFAULT nextval('identity_eco_generation'),
 state jsonb NOT NULL DEFAULT '{}',
 hello jsonb,
 lease_until timestamptz,
 expires_at timestamptz NOT NULL DEFAULT now() + interval '4 minutes',
 external_revision bigint NOT NULL DEFAULT 0,
 external_view text NOT NULL DEFAULT '',
 PRIMARY KEY(room_id,staff)
);
CREATE INDEX support_net_session ON support_net_endpoints(session_id);
CREATE INDEX support_net_expiry ON support_net_endpoints(expires_at);

CREATE VIEW support_net_live AS
 SELECT b.room_id,b.generation,b.staff,b.handle,b.instance,b.epoch,b.hello,b.grant_id,
        s.user_id,s.auth_time
 FROM support_net_endpoints b JOIN support_rooms r ON r.id=b.room_id AND r.generation=b.generation
 JOIN identity_sessions s ON s.token_hash=b.session_id
 JOIN identity_users u ON u.id=s.user_id
 WHERE r.accepted_at IS NOT NULL AND r.customer_mossnet AND r.agent_mossnet
 AND (s.user_id,b.installation)=(CASE WHEN b.staff THEN r.agent ELSE r.customer END,
                                CASE WHEN b.staff THEN r.agent_device ELSE r.customer_device END)
 AND b.instance IS NOT NULL AND b.lease_until>now() AND b.expires_at>now()
 AND s.client_kind='desktop' AND s.revoked_at IS NULL AND s.expires_at>now()
 AND u.access_status='active' AND s.authz_version=u.authz_version
 AND NOT EXISTS(SELECT 1 FROM identity_logout_events ev WHERE ev.issuer=s.issuer AND ev.closed_sid=s.sid);

-- Never publish a support endpoint to a catalogue. A route is visible only
-- when both active participants permit it and the operator is available.
CREATE VIEW support_net_routes AS
 SELECT a.room_id,a.instance AS agent,b.instance AS customer,
        greatest(a.grant_id,b.grant_id) AS grant_id,
        c.id AS listing_id,c.generation AS revision,c.version,
        coalesce(a.hello->'policy'->>'manual','')='' AS public_route,
        v.instance AS operator,v.epoch,v.hello
 FROM support_net_live a JOIN support_net_live b ON a.room_id=b.room_id AND a.staff AND NOT b.staff
 JOIN identity_eco_cards c ON c.category='network' AND c.status='approved'
       AND c.owner_id NOT IN (a.user_id,b.user_id)
 JOIN identity_eco_live v ON v.user_id=c.owner_id AND v.device_id=c.device_id
 WHERE v.hello->>'publicOffer'=c.id::text AND v.hello->'listen' ? 'network.relay'
 AND (v.hello->>'ice'='true' OR jsonb_array_length(v.hello->'tcp')>0)
 AND ((c.free AND c.network_default AND c.network_approved
       AND a.hello->'policy'->>'public'='true' AND b.hello->'policy'->>'public'='true'
       AND coalesce(a.hello->'policy'->>'manual','')='' AND coalesce(b.hello->'policy'->>'manual','')='')
      OR (a.hello->'policy'->>'manual'=c.id::text AND b.hello->'policy'->>'manual'=c.id::text
       AND a.hello->'policy'->>'manualVersion'=c.version::text AND b.hello->'policy'->>'manualVersion'=c.version::text));

-- Invalidate old offers and relay permits on a generation change, logout,
-- replacement or end, leaving the short replay tombstone until normal expiry.
CREATE FUNCTION support_retire_leg() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.instance IS NOT NULL THEN
   UPDATE identity_eco_rooms SET closed=true,offer=NULL,answer=NULL,operator=NULL,route_revision=NULL
    WHERE (caller=OLD.instance OR callee=OLD.instance OR
          (use_code='network.relay' AND caller IN
           (SELECT instance FROM support_net_endpoints WHERE room_id=OLD.room_id AND staff<>OLD.staff)))
    AND expires_at>now() AND (NOT closed OR operator IS NOT NULL);
 END IF;
 RETURN NULL;
END
$$;
CREATE TRIGGER support_lease_retired AFTER DELETE ON support_net_endpoints
 FOR EACH ROW EXECUTE FUNCTION support_retire_leg();
CREATE TRIGGER support_alias_rotated AFTER UPDATE OF instance,grant_id ON support_net_endpoints
 FOR EACH ROW WHEN (OLD.instance IS DISTINCT FROM NEW.instance OR OLD.grant_id<>NEW.grant_id)
 EXECUTE FUNCTION support_retire_leg();
CREATE FUNCTION support_rotate_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM support_net_endpoints WHERE room_id=NEW.id AND generation<>NEW.generation;
 RETURN NULL;
END
$$;
CREATE TRIGGER support_generation_changed AFTER UPDATE OF generation ON support_rooms
 FOR EACH ROW WHEN (OLD.generation<>NEW.generation)
 EXECUTE FUNCTION support_rotate_generation();
CREATE TABLE support_events(trace text NOT NULL,body jsonb NOT NULL,created_at timestamptz not null default now()); CREATE INDEX support_events_trace ON support_events(trace,created_at);
