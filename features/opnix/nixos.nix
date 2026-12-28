# Secrets from 1Password. Modules declare them in services.onepassword-secrets.secrets.
{ inputs, ... }:
{
  imports = [ inputs.opnix.nixosModules.default ];

  services.onepassword-secrets = {
    enable = true;
    tokenFile = "/etc/opnix-token";
    systemdIntegration = {
      enable = true;
      changeDetection = {
        enable = true; # only restart services when their secret changes
        hashFile = "/var/lib/opnix/secret-hashes";
      };
    };
  };
}
