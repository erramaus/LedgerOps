import { MemoryFirmStore } from '../server/firmStore.js'

/** Explicit test-only provisioning for existing authenticated route tests. */
export function ownerFixture(subject: string) {
  const store = new MemoryFirmStore()
  const ready = (async () => {
    const firm = await store.createFirm('Test firm')
    const user = await store.createUser('https://idp.test', subject)
    await store.addFirmMember(firm.id, user.id, 'owner')
  })()
  return {
    async activeFirmMemberships(issuer: string, value: string) {
      await ready
      return store.activeFirmMemberships(issuer, value)
    },
  }
}
