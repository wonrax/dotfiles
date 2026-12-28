{ config, ... }:
{
  services.onepassword-secrets.secrets.vector = {
    reference = "op://host-pumpkin/vector/envfile";
    services = [ "vector" ];
  };

  dotfiles.vector = {
    enable = true;
    environmentFile = config.services.onepassword-secrets.secretPaths.vector;
  };
}
