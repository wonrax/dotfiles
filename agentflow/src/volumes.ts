/**
 * Which shared nix stores are in use on this host. Read by the daemon, which
 * reclaims them, and by `af volumes`, which lists them.
 */

/** the volume an image's containers share at /nix; see `nixVolume` in engine.ts for why it is per image */
export const nixVolumeName = (imageId: string) =>
  `agentflow-nix-${imageId.replace(/^sha256:/, "").slice(0, 12)}`;

/**
 * The volume every tagged image would use, mapped to that image. A task can
 * name an image of its own, so `agentflow:latest` alone doesn't say which
 * stores are live: judged by it, the store of every other image is a leftover
 * to delete and never one to collect. A rebuild moves the tag, which is what
 * makes the previous build's volume a leftover.
 *
 * Takes the output of `docker image ls --no-trunc` in IMAGE_LS_FORMAT.
 */
export const liveNixVolumes = (imageLs: string): Map<string, string> => {
  const live = new Map<string, string>();
  for (const line of imageLs.split("\n")) {
    const [ref, id] = line.trim().split(" ");
    if (!id || ref.includes("<none>")) continue;
    const name = nixVolumeName(id);
    if (!live.has(name)) live.set(name, ref);
  }
  return live;
};

export const IMAGE_LS_FORMAT = "{{.Repository}}:{{.Tag}} {{.ID}}";
