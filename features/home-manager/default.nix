# How Home Manager runs on every machine: as part of the system, so it's activated on every switch.
{
  inputs,
  unstablePkgs,
  user,
  ...
}:
{
  home-manager = {
    useUserPackages = true;
    useGlobalPkgs = true;
    extraSpecialArgs = { inherit inputs unstablePkgs user; };
  };
}
