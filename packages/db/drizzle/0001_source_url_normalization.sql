ALTER TABLE "sources" DROP CONSTRAINT IF EXISTS "sources_url_canonical";
--> statement-breakpoint
CREATE FUNCTION "normalize_source_url"("input" text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
DECLARE
	"value" text := btrim("input");
	"authority" text;
	"authority_parts" text[];
	"host" text;
	"port_text" text;
	"port_number" integer;
	"tail" text;
	"path" text;
	"query" text := '';
BEGIN
	IF "value" = ''
		OR "value" ~ '[[:space:]]'
		OR strpos("value", '%') > 0
		OR strpos("value", chr(92)) > 0
	THEN
		RAISE EXCEPTION 'source URL is not canonicalizable'
			USING ERRCODE = '22023';
	END IF;

	"value" := regexp_replace("value", '#.*$', '');
	IF "value" !~* '^https://' THEN
		RAISE EXCEPTION 'source URL requires HTTPS'
			USING ERRCODE = '22023';
	END IF;

	"authority" := substring("value" from '^[Hh][Tt][Tt][Pp][Ss]://([^/?#]+)');
	IF "authority" IS NULL OR strpos("authority", '@') > 0 THEN
		RAISE EXCEPTION 'source URL requires a credential-free authority'
			USING ERRCODE = '22023';
	END IF;

	"authority_parts" := regexp_match(
		"authority",
		'^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:([0-9]+))?$'
	);
	IF "authority_parts" IS NULL THEN
		RAISE EXCEPTION 'source URL authority is invalid'
			USING ERRCODE = '22023';
	END IF;

	"host" := lower("authority_parts"[1]);
	"port_text" := "authority_parts"[3];
	IF "port_text" IS NULL THEN
		"authority" := "host";
	ELSE
		BEGIN
			"port_number" := "port_text"::integer;
		EXCEPTION WHEN numeric_value_out_of_range THEN
			RAISE EXCEPTION 'source URL port is invalid'
				USING ERRCODE = '22023';
		END;
		IF "port_number" > 65535 THEN
			RAISE EXCEPTION 'source URL port is invalid'
				USING ERRCODE = '22023';
		END IF;
		"authority" := "host" || CASE
			WHEN "port_number" = 443 THEN ''
			ELSE ':' || "port_number"::text
		END;
	END IF;

	"tail" := substring("value" from char_length("host") + char_length(coalesce(':' || "port_text", '')) + 9);
	IF strpos("tail", '?') = 0 THEN
		"path" := "tail";
	ELSE
		"path" := split_part("tail", '?', 1);
		"query" := substring("tail" from strpos("tail", '?'));
		IF "query" = '?' THEN
			"query" := '';
		END IF;
	END IF;

	IF lower("path") ~ '(^|/)(\.|\.\.)(/|$)' THEN
		RAISE EXCEPTION 'source URL path contains a dot segment'
			USING ERRCODE = '22023';
	END IF;
	"path" := regexp_replace("path", '/+$', '');

	RETURN 'https://' || "authority" || "path" || "query";
END;
$$;
--> statement-breakpoint
CREATE FUNCTION "normalize_source_url_trigger"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	NEW."url" := normalize_source_url(NEW."url");
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "sources_normalize_url_trigger"
BEFORE INSERT OR UPDATE OF "url" ON "sources"
FOR EACH ROW
EXECUTE FUNCTION normalize_source_url_trigger();
