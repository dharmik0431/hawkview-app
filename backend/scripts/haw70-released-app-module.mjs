/**
 * The witness module for one application version, assembled from that version's
 * OWN providers.
 *
 * Why a module rather than `AppModule`: `bootstrap.ts` documents that its
 * `module` parameter exists so a test can boot a smaller module "without
 * opening a second code path -- the factory call, the options, the middleware
 * and their order are identical either way". So this is the sanctioned seam,
 * and the guard chain, pipes and middleware are the real ones.
 *
 * What is NOT replaced: `AuthModule` -- so `IdentityAuthGuard` is still the
 * global APP_GUARD and still performs token verification, assurance and
 * console-session handling before organization resolution -- and the tenants
 * controllers, services and `SchedulerTokenVerifier`.
 *
 * What IS replaced, narrowly: the provider that would reach a provider network.
 * Its replacement is supplied by the caller, so the seam is visible in one
 * place instead of scattered through the graph.
 */
export async function buildHaw70WitnessModule(load, overrides) {
  const { Module } = await import('@nestjs/common');
  const { AuthModule } = await load('auth/auth.module.js');
  const { PrismaModule } = await load('prisma/prisma.module.js');
  const { TenantsModule } = await load('tenants/tenants.module.js');
  const decorate = Module({
    imports: [PrismaModule, AuthModule, TenantsModule],
    providers: [],
  });
  class Haw70WitnessModule {}
  decorate(Haw70WitnessModule);
  return { Haw70WitnessModule, overrides };
}
