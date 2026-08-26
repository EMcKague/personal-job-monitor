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
	"tail" text;
	"path" text;
	"query" text;
	"component" text;
	"normalized_component" text;
	"character" text;
	"hex_bytes" text;
	"component_number" integer;
	"cursor" integer;
	"hex_cursor" integer;
BEGIN
	IF "value" = '' THEN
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
		"port_text" := ltrim("port_text", '0');
		IF "port_text" = '' THEN
			"port_text" := '0';
		END IF;
		"authority" := "host" || CASE
			WHEN "port_text" = '443' THEN ''
			ELSE ':' || "port_text"
		END;
	END IF;

	"tail" := regexp_replace("value", '^[^:]+://[^/?#]+', '');
	IF strpos("tail", '?') = 0 THEN
		"path" := "tail";
	ELSE
		"path" := split_part("tail", '?', 1);
		"query" := substring("tail" from strpos("tail", '?') + 1);
	END IF;

	IF strpos("path", chr(92)) > 0 THEN
		RAISE EXCEPTION 'source URL path contains a backslash'
			USING ERRCODE = '22023';
	END IF;
	IF lower("path") ~ '(^|/)(\.|%2e){1,2}(/|$)' THEN
		RAISE EXCEPTION 'source URL path contains a dot segment'
			USING ERRCODE = '22023';
	END IF;
	"path" := regexp_replace("path", '/+$', '');

	FOR "component_number" IN 1..2 LOOP
		"component" := CASE WHEN "component_number" = 1 THEN "path" ELSE "query" END;
		IF "component" IS NULL THEN
			CONTINUE;
		END IF;

		"normalized_component" := '';
		"cursor" := 1;
		WHILE "cursor" <= char_length("component") LOOP
			"character" := substring("component" from "cursor" for 1);
			IF "character" = '%' THEN
				IF "cursor" + 2 <= char_length("component")
					AND substring("component" from "cursor" + 1 for 2) ~ '^[0-9A-Fa-f]{2}$'
				THEN
					"normalized_component" := "normalized_component"
						|| substring("component" from "cursor" for 3);
					"cursor" := "cursor" + 3;
					CONTINUE;
				END IF;
				"normalized_component" := "normalized_component" || '%25';
			ELSIF "component_number" = 2 AND "character" = chr(92) THEN
				"normalized_component" := "normalized_component" || '%5C';
			ELSIF "character" ~ '^[[:space:]]$' THEN
				"hex_bytes" := upper(encode(convert_to("character", 'UTF8'), 'hex'));
				"hex_cursor" := 1;
				WHILE "hex_cursor" <= char_length("hex_bytes") LOOP
					"normalized_component" := "normalized_component"
						|| '%' || substring("hex_bytes" from "hex_cursor" for 2);
					"hex_cursor" := "hex_cursor" + 2;
				END LOOP;
			ELSE
				"normalized_component" := "normalized_component" || "character";
			END IF;
			"cursor" := "cursor" + 1;
		END LOOP;

		IF "component_number" = 1 THEN
			"path" := "normalized_component";
		ELSE
			"query" := "normalized_component";
		END IF;
	END LOOP;

	RETURN 'https://' || "authority" || "path" || CASE
		WHEN "query" IS NULL OR "query" = '' THEN ''
		ELSE '?' || "query"
	END;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE
	"collision_url" text;
BEGIN
	SELECT "normalized_url"
	INTO "collision_url"
	FROM (
		SELECT normalize_source_url("url") AS "normalized_url"
		FROM "sources"
		WHERE "archived_at" IS NULL
	) AS "normalized_sources"
	GROUP BY "normalized_url"
	HAVING count(*) > 1
	LIMIT 1;

	IF "collision_url" IS NOT NULL THEN
		RAISE EXCEPTION 'source URL normalization collision: %', "collision_url"
			USING ERRCODE = '23505';
	END IF;
END;
$$;
--> statement-breakpoint
UPDATE "sources"
SET "url" = normalize_source_url("url")
WHERE "url" IS DISTINCT FROM normalize_source_url("url");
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
