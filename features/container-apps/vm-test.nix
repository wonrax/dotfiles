# The module on a machine with yorgos's Postgres rules, and a second machine that tries to get in.
#   nix build .#checks.x86_64-linux.container-apps
{ testers, opnix }:
testers.runNixOSTest {
  name = "container-apps";

  nodes.server =
    { lib, pkgs, ... }:
    {
      imports = [
        opnix.nixosModules.default
        ./nixos.nix
        ../../hosts/yorgos/postgres.nix
      ];

      virtualisation = {
        memorySize = 2048;
        diskSize = 4096;
        podman.enable = true;
      };
      environment.systemPackages = [ pkgs.postgresql_18 ];

      dotfiles.containerApps.demo = {
        image = "localhost/demo:latest";
        autoUpdate = false;
        network = "demo";
        postgres = {
          enable = true;
          database = "demo";
        };
        containers = {
          demo-migrate = {
            kind = "migration";
            cmd = [ "migrate" ];
            volumes = [ "/var/lib/demo:/state" ];
          };
          demo-web = {
            port = {
              host = 3000;
              container = 8000;
            };
            cmd = [ "web" ];
            volumes = [ "/var/lib/demo:/state" ];
          };
          demo-cache = {
            kind = "backing";
            cmd = [ "cache" ];
          };
          demo-copy = {
            kind = "job";
            cmd = [ "copy" ];
            volumes = [ "/var/lib/demo:/state" ];
          };
        };
      };

      systemd.tmpfiles.rules = [ "d /var/lib/demo 0755 root root -" ];

      systemd.services = {
        demo-password = {
          after = [ "postgresql.target" ];
          requires = [ "postgresql.target" ];
          path = [ pkgs.postgresql_18 ];
          serviceConfig = {
            Type = "oneshot";
            RemainAfterExit = true;
            User = "postgres";
          };
          script = ''psql -c "ALTER ROLE demo PASSWORD 'secret'"'';
        };
        demo-image = {
          path = [ pkgs.podman ];
          serviceConfig = {
            Type = "oneshot";
            RemainAfterExit = true;
          };
          script = ''
            podman load -i ${
              pkgs.dockerTools.buildLayeredImage {
                name = "localhost/demo";
                tag = "latest";
                contents = [
                  pkgs.dockerTools.binSh
                  pkgs.coreutils
                  pkgs.postgresql_18
                  pkgs.python3Minimal
                ];
                config.Entrypoint = [
                  (pkgs.writeShellScript "demo" ''
                    export PGPASSWORD=secret
                    case "$1" in
                      migrate)
                        sleep 2
                        echo run >> /state/migrations
                        python3 -c 'import socket; socket.create_connection(("demo-cache", 6379), 5)' || exit 1
                        [ ! -e /state/fail ] || exit 1
                        psql -h host.containers.internal -U demo demo -c 'SELECT 1'
                        ;;
                      cache) exec python3 -m http.server 6379 ;;
                      copy) echo run >> /state/copies ;;
                      web)
                        wc -l < /state/migrations > /state/migrations-seen-by-web
                        mkdir -p /tmp && cd /tmp && exec python3 -m http.server 8000
                        ;;
                    esac
                  '')
                ];
              }
            }
          '';
        };
      }
      //
        lib.genAttrs [ "podman-demo-cache" "podman-demo-migrate" "podman-demo-web" "podman-demo-copy" ]
          (_: {
            after = [
              "demo-image.service"
              "demo-password.service"
            ];
            requires = [
              "demo-image.service"
              "demo-password.service"
            ];
          });
    };

  nodes.outsider =
    { pkgs, ... }:
    {
      environment.systemPackages = [ pkgs.postgresql_18 ];
    };

  testScript = ''
    def migrations():
        return int(server.succeed("wc -l < /var/lib/demo/migrations"))

    start_all()
    server.wait_for_unit("podman-demo-web.service")
    server.wait_until_succeeds("curl --fail http://localhost:3000")

    with subtest("the migration reached Postgres and finished before the web server started"):
        assert migrations() == 1
        server.succeed("grep -x 1 /var/lib/demo/migrations-seen-by-web")
        server.succeed("test $(systemctl show -P Result podman-demo-migrate) = success")

    with subtest("the units have no circular dependencies"):
        server.fail("journalctl -b | grep 'ordering cycle'")

    with subtest("restarting a service, as podman-auto-update does, runs the migration first"):
        server.succeed("systemctl restart podman-demo-web")
        assert migrations() == 2
        server.wait_until_succeeds("grep -x 2 /var/lib/demo/migrations-seen-by-web")
        assert server.succeed("wc -l < /var/lib/demo/copies").strip() == "1"

    with subtest("the target restarts everything"):
        server.succeed("systemctl restart podman-compose-demo-root.target")
        server.wait_until_succeeds("curl --fail http://localhost:3000")
        assert migrations() == 3
        assert server.succeed("wc -l < /var/lib/demo/copies").strip() == "2"

    with subtest("services don't start after a failed migration"):
        server.succeed("touch /var/lib/demo/fail")
        server.fail("systemctl restart podman-demo-web")
        server.fail("curl --fail http://localhost:3000")
        server.succeed("rm /var/lib/demo/fail")
        server.succeed("systemctl restart podman-demo-web")
        server.wait_until_succeeds("curl --fail http://localhost:3000")

    with subtest("nothing is reachable from outside"):
        outsider.wait_for_unit("multi-user.target")
        outsider.succeed("ping -c 1 server")
        outsider.fail("curl --max-time 5 http://server:3000")
        outsider.fail("PGCONNECT_TIMEOUT=5 PGPASSWORD=secret psql -h server -U demo demo -c 'SELECT 1'")

    with subtest("Postgres itself also refuses addresses it doesn't know"):
        server.succeed("systemctl stop firewall")
        status, output = outsider.execute(
            "PGCONNECT_TIMEOUT=5 PGPASSWORD=secret psql -h server -U demo demo -c 'SELECT 1' 2>&1"
        )
        assert status != 0 and "no pg_hba.conf entry" in output, output
  '';
}
