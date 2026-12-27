# One-off move of Stalwart 0.15 to v1. Delete this file, and its package in
# flake.nix, once v1 has proven itself.
#
# Run as root on yorgos while it still runs the 0.15 generation:
#   stalwart-to-v1 prepare   copies everything with 0.15 still serving mail;
#                            repeat as often as you like
#   stalwart-to-v1 cutover   stops 0.15 and copies the rest; deploy the v1
#                            config right after it, so build that beforehand
#
# stalwart-migrate only reads the 0.15 database, so until v1 has received new
# mail the way back is to deploy the previous generation.
#
# /var/lib/stalwart-migrate ends up holding a full mail dump and the settings
# with their secrets. Remove it together with this file.
{
  lib,
  writeShellApplication,
  fetchurl,
  python3,
  postgresql_18,
  stalwart-migrate,
  jq,
  util-linux,
  domain ? "wrx.sh",
  url ? "https://mail.${domain}",
  secretFile,
}:
let
  exportScript = fetchurl {
    url = "https://raw.githubusercontent.com/stalwartlabs/stalwart/v1.3.1/resources/scripts/migrate_v016.py";
    hash = "sha256-p8+CuR9g1wqm0D7w+wxTOWyr17QkjAl25KqyNVCi8G0=";
  };
  python = python3.withPackages (ps: [
    ps.requests
    ps.urllib3
  ]);
in
writeShellApplication {
  name = "stalwart-to-v1";
  runtimeInputs = [
    python
    postgresql_18
    stalwart-migrate
    jq
    util-linux
  ];
  text = ''
    state=/var/lib/stalwart-migrate
    marker=/var/lib/stalwart-mail/v1-migrated
    umask 077
    mkdir -p "$state"
    cd "$state"

    if [[ -e $marker ]]; then
      echo "Already migrated ($marker exists)." >&2
      exit 1
    fi

    # postgres can't enter the state directory, so run psql from /
    pg() { (cd / && runuser -u postgres -- "$@"); }

    migrate() {
      local command=$1
      shift
      stalwart-migrate "$command" --source source.json --v015-export export.json --state state "$@"
    }

    case "''${1:-}" in
      prepare)
        lists=$(pg psql -d stalwart-mail -Atc "SELECT address || ' -> ' || string_agg(name, ', ') FROM emails WHERE type = 'list' OR address IN (SELECT address FROM emails GROUP BY address HAVING count(*) > 1) GROUP BY address")
        if [[ -n $lists ]]; then
          echo "v1 delivers an address of the SQL directory to one account only. Recreate these as mailing lists in v1:" >&2
          echo "$lists" >&2
          [[ ''${ALLOW_LISTS:-} == 1 ]] || { echo "Set ALLOW_LISTS=1 to continue anyway." >&2; exit 1; }
        fi

        # Needs the running 0.15: the DKIM keys are only available from its API.
        python3 -I ${exportScript} dump --url ${lib.escapeShellArg url} \
          --username admin --password "$(< ${secretFile})"
        echo '[]' > no-principals.json
        python3 -I ${exportScript} convert --settings settings.json \
          --principals no-principals.json --keep-paths
        # The API returns the password as an unexpanded %{file:...}% macro.
        jq '.authSecret = {"@type": "File", filePath: $path}' --arg path ${lib.escapeShellArg secretFile} \
          config.json > source.json
        jq '.database = "stalwart"' source.json > target.json

        if [[ $(pg psql -Atc "SELECT 1 FROM pg_database WHERE datname = 'stalwart'") != 1 ]]; then
          pg createdb --owner stalwart-mail stalwart
        fi

        migrate prepare
        migrate run --target target.json
        echo "Copied. Review $state/state/prepare-report.txt, then run: stalwart-to-v1 cutover"
        ;;

      cutover)
        migrate prepare --non-interactive
        systemctl stop stalwart
        trap 'echo "Not finished, and mail is down. The 0.15 data is untouched: systemctl start stalwart" >&2' EXIT
        pg pg_dump --format=custom stalwart-mail > "stalwart-mail-$(date +%Y%m%d%H%M%S).dump"
        migrate run --final --yes --verify-full --target target.json
        touch "$marker"
        trap - EXIT
        echo "Done. Deploy the v1 configuration now, mail is down until then."
        ;;

      *)
        echo "usage: stalwart-to-v1 prepare|cutover" >&2
        exit 2
        ;;
    esac
  '';
}
