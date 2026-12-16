import hre from 'hardhat'
import { encodeAbiParameters, getAddress, keccak256, labelhash } from 'viem'
import { describe, expect, it } from 'vitest'

import {
  commitUnderGeneralTerms,
  deployNamesV2,
  FAR_FUTURE,
  implementationOf,
  node,
  proxyAdminOf,
  registerWithCredit,
  registration,
  signIntent,
  signRegistration,
  storageLayout,
  YEAR_PRICE_USD,
} from './fixtures/namesV2.js'

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const [, adminClient, guardianClient, registrarClient, aliceClient, bobClient] =
  await connection.viem.getWalletClients()
const admin = adminClient.account
const guardian = guardianClient.account
const registrar = registrarClient.account
const alice = aliceClient.account
const bob = bobClient.account

const PAID = 'paidname'
const CREDITED = 'creditname'
const TEAM = `team.${PAID}`
const SEVEN = ['one', 'two', 'three', 'four', 'five', 'six', 'seven']
const SUBNAMES = [
  [TEAM, alice],
  [`support.${TEAM}`, alice],
  ...SEVEN.map((label) => [`${label}.${CREDITED}`, bob] as const),
] as const
const PENDING = registration('pendingname', alice.address)
const PRICE = 2n * YEAR_PRICE_USD
const ALLOWANCE = 1000n * 10n ** 18n
const BATCH = ['subnameRegistrar', 'controller', 'sponsor'] as const
type Upgraded = (typeof BATCH)[number]
type Stack = Awaited<ReturnType<typeof deployNamesV2>>

const registrarAllowance = async (sponsor: `0x${string}`) =>
  BigInt(
    (await publicClient.getStorageAt({
      address: sponsor,
      slot: keccak256(
        encodeAbiParameters(
          [{ type: 'address' }, { type: 'uint256' }],
          [registrar.address, 0n],
        ),
      ),
    }))!,
  )

const balanceOf = (address: `0x${string}`) =>
  publicClient.getBalance({ address })

const implementations = async (f: Stack) => ({
  subnameRegistrar: await implementationOf(
    connection,
    f.subnameRegistrar.address,
  ),
  controller: await implementationOf(connection, f.controller.address),
  sponsor: await implementationOf(connection, f.sponsor.address),
})

async function upgrade(
  f: Stack,
  contract: Upgraded,
  implementation: `0x${string}`,
) {
  const proxyAdmin = await proxyAdminOf(connection, f[contract].address)
  await proxyAdmin.write.upgradeAndCall(
    [f[contract].address, implementation, '0x'],
    { account: admin },
  )
}

async function fixture() {
  const f = await deployNamesV2(connection, {
    owner: admin.address,
    beneficiary: admin.address,
  })
  const viem = connection.viem
  const candidates = await implementations(f)
  await upgrade(
    f,
    'subnameRegistrar',
    (
      await viem.deployContract('SubnameRegistrarV2_2', [
        f.ens.address,
        f.baseRegistrar.address,
      ])
    ).address,
  )
  await upgrade(
    f,
    'controller',
    (
      await viem.deployContract('SimplexControllerV2_2', [])
    ).address,
  )
  await upgrade(
    f,
    'sponsor',
    (
      await viem.deployContract('SimplexSponsorV2_2', [f.controller.address])
    ).address,
  )
  const v2_2 = await implementations(f)
  const deployed = {
    subnameRegistrar: await viem.getContractAt(
      'SubnameRegistrarV2_2',
      f.subnameRegistrar.address,
    ),
    controller: await viem.getContractAt(
      'SimplexControllerV2_2',
      f.controller.address,
    ),
    sponsor: await viem.getContractAt('SimplexSponsorV2_2', f.sponsor.address),
  }

  const { subnameRegistrar, controller, sponsor } = deployed
  await controller.write.setBeneficiary([guardian.address], { account: admin })
  await controller.write.setDirectRegistrationOpen([true], {
    account: guardian,
  })
  const paid = registration(PAID, alice.address)
  await commitUnderGeneralTerms(connection, controller, paid, {
    account: alice,
  })
  await controller.write.register([paid], { account: alice, value: PRICE })
  const { blockNumber } = await publicClient.getTransactionReceipt({
    hash: await commitUnderGeneralTerms(connection, controller, PENDING, {
      account: alice,
    }),
  })
  const committedAt = (await publicClient.getBlock({ blockNumber })).timestamp
  await sponsor.write.setRegistrarAllowance([registrar.address, ALLOWANCE], {
    account: guardian,
  })
  const credited = registration(CREDITED, bob.address)
  await commitUnderGeneralTerms(connection, controller, credited, {
    account: bob,
  })
  await registerWithCredit(connection, sponsor, credited, {
    account: registrar,
  })

  for (const account of [alice, bob])
    await f.ens.write.setApprovalForAll([subnameRegistrar.address, true], {
      account,
    })
  await subnameRegistrar.write.createSubname([node(PAID), 'team'], {
    account: alice,
  })
  await subnameRegistrar.write.createSubname([node(TEAM), 'support'], {
    account: alice,
  })
  for (const label of SEVEN.slice(0, 6))
    await subnameRegistrar.write.createSubname([node(CREDITED), label], {
      account: bob,
    })
  const create = {
    parentNode: node(CREDITED),
    label: SEVEN[6],
    nonce: 0n,
    deadline: FAR_FUTURE,
  }
  await subnameRegistrar.write.createSubnameWithSig(
    [
      create.parentNode,
      create.label,
      create.nonce,
      create.deadline,
      await signIntent(
        publicClient,
        bobClient,
        'SimplexSubnames',
        subnameRegistrar.address,
        'CreateSubname',
        create,
      ),
    ],
    { account: registrar },
  )

  return { ...f, candidates, v2_2, deployed, committedAt }
}
const load = () => connection.networkHelpers.loadFixture(fixture)
type Fixture = Awaited<ReturnType<typeof fixture>>

async function upgraded() {
  const f = await load()
  for (const contract of BATCH)
    await upgrade(f, contract, f.candidates[contract])
  return f
}

async function storedState(f: Fixture) {
  const { subnameRegistrar, controller, sponsor } = f
  const tracked = async (name: string) => ({
    parentOf: await subnameRegistrar.read.parentOf([node(name)]),
    generationAt: await subnameRegistrar.read.generationAt([node(name)]),
    generation: await subnameRegistrar.read.generation([node(name)]),
    expiryOf: await subnameRegistrar.read.expiryOf([node(name)]),
    childIndexed: await subnameRegistrar.read.childIndexed([node(name)]),
    children: await subnameRegistrar.read.getChildren([node(name), 0n, 10n]),
    ownerOf: await subnameRegistrar.read.ownerOf([BigInt(node(name))]),
  })
  const names = [PAID, CREDITED, ...SUBNAMES.map(([name]) => name)]
  return {
    subnameRegistrar: {
      resolver: await subnameRegistrar.read.resolver(),
      nonces: await subnameRegistrar.read.nonces([bob.address]),
      names: Object.fromEntries(
        await Promise.all(
          names.map(async (name) => [name, await tracked(name)] as const),
        ),
      ),
    },
    controller: {
      owner: await controller.read.owner(),
      pendingOwner: await controller.read.pendingOwner(),
      beneficiary: await controller.read.beneficiary(),
      sponsor: await controller.read.sponsor(),
      namePolicy: await controller.read.namePolicy(),
      defaultResolver: await controller.read.defaultResolver(),
      wasDefaultResolver: await controller.read.wasDefaultResolver([
        f.resolver.address,
      ]),
      publicSalesOpen: await controller.read.publicSalesOpen(),
      prices: await controller.read.prices(),
      minCharLength: await controller.read.minCharLength(),
      ens: await controller.read.ens(),
      minCommitmentAge: await controller.read.minCommitmentAge(),
      maxCommitmentAge: await controller.read.maxCommitmentAge(),
      tldNode: await controller.read.tldNode(),
      tldSuffix: await controller.read.tldSuffix(),
      smpxNft: await controller.read.smpxNft(),
      nftGateEnabled: await controller.read.nftGateEnabled(),
      commitments: await controller.read.commitments([
        await controller.read.makeCommitment([PENDING]),
      ]),
      balance: await balanceOf(controller.address),
    },
    sponsor: {
      registrarAllowance: await registrarAllowance(sponsor.address),
      nonces: await sponsor.read.nonces([bob.address]),
    },
  }
}

describe('the upgrade batch from simplex-mainnet-v2.2', () => {
  it('the storage layout of each v2.2 copy is the start of the layout of its candidate', async () => {
    const variables = async (contractName: string) =>
      (await storageLayout(hre.artifacts, contractName)).map(
        ({ contract, ...variable }) => variable,
      )
    for (const name of [
      'SubnameRegistrar',
      'SimplexController',
      'SimplexSponsor',
    ]) {
      const deployed = await variables(`${name}V2_2`)
      expect((await variables(name)).slice(0, deployed.length), name).toEqual(
        deployed,
      )
    }
  })

  it('after the upgrade of the subname registrar, then of the controller, then of the sponsor, each implementation slot holds its intended implementation and every stored value is unchanged', async () => {
    const f = await load()
    const written = await storedState(f)
    expect(written).toMatchObject({
      subnameRegistrar: { nonces: 1n },
      controller: {
        beneficiary: getAddress(guardian.address),
        publicSalesOpen: true,
        commitments: f.committedAt,
        balance: PRICE,
      },
      sponsor: { registrarAllowance: ALLOWANCE - PRICE, nonces: 1n },
    })
    const expected = { ...f.v2_2 }
    for (const contract of BATCH) {
      await upgrade(f, contract, f.candidates[contract])
      expected[contract] = f.candidates[contract]
      expect(await implementations(f), contract).toEqual(expected)
      expect(await storedState(f), contract).toEqual(written)
    }
  })

  describe('after the batch', () => {
    it('the subnames written before are kept, the subname of a subname and the seven of one name included', async () => {
      const f = await upgraded()
      for (const [name, holder] of SUBNAMES)
        expect(
          await f.subnameRegistrar.read.ownerOf([BigInt(node(name))]),
          name,
        ).toBe(getAddress(holder.address))
    })

    it('a new subname of a subname is refused', async () => {
      const f = await upgraded()
      await expect(
        f.subnameRegistrar.write.createSubname([node(TEAM), 'other'], {
          account: alice,
        }),
      ).toBeRevertedWithString('subname limit')
    })

    it('a new subname of the name with seven is refused until four are left after deletions, and a sixth is then refused', async () => {
      const f = await upgraded()
      const create = (label: string) =>
        f.subnameRegistrar.write.createSubname([node(CREDITED), label], {
          account: bob,
        })
      const remove = (label: string) =>
        f.subnameRegistrar.write.deleteSubname([node(CREDITED), label], {
          account: bob,
        })
      await expect(create('eight')).toBeRevertedWithString('subname limit')
      await remove('one')
      await remove('two')
      await expect(create('eight')).toBeRevertedWithString('subname limit')
      await remove('three')
      await create('eight')
      await expect(create('nine')).toBeRevertedWithString('subname limit')
      expect(
        await f.subnameRegistrar.read.childrenLength([node(CREDITED)]),
      ).toBe(5n)
    })

    it('the name committed before the batch is registered on the payable path', async () => {
      const f = await upgraded()
      await f.controller.write.register([PENDING], {
        account: alice,
        value: PRICE,
      })
      expect(
        await f.baseRegistrar.read.ownerOf([BigInt(labelhash(PENDING.label))]),
      ).toBe(getAddress(alice.address))
    })

    it('withdraw(amount) called by the owner or the guardian sends the amount to the guardian, and reverts for any other caller', async () => {
      const f = await upgraded()
      await expect(
        f.controller.write.withdraw([YEAR_PRICE_USD], { account: alice }),
      ).toBeRevertedWithCustomError('NotOwnerOrBeneficiary')
      const before = await balanceOf(guardian.address)
      await f.controller.write.withdraw([YEAR_PRICE_USD], { account: admin })
      const afterOwner = await balanceOf(guardian.address)
      expect(afterOwner - before).toBe(YEAR_PRICE_USD)
      const { gasUsed, effectiveGasPrice } =
        await publicClient.getTransactionReceipt({
          hash: await f.controller.write.withdraw([YEAR_PRICE_USD], {
            account: guardian,
          }),
        })
      expect(
        (await balanceOf(guardian.address)) -
          afterOwner +
          gasUsed * effectiveGasPrice,
      ).toBe(YEAR_PRICE_USD)
      expect(await balanceOf(f.controller.address)).toBe(0n)
    })

    it('withdraw(amount) above the balance reverts with InsufficientBalance', async () => {
      const f = await upgraded()
      await expect(
        f.controller.write.withdraw([PRICE + 1n], { account: admin }),
      )
        .toBeRevertedWithCustomError('InsufficientBalance')
        .withArgs([PRICE + 1n, PRICE])
    })

    it('withdraw() reverts without a reason, and the balance is unchanged', async () => {
      const f = await upgraded()
      await expect(
        f.deployed.controller.write.withdraw({ account: admin }),
      ).toBeRevertedWithoutReason()
      expect(await balanceOf(f.controller.address)).toBe(PRICE)
    })

    it("the registrar's credits are zero and its allowance is kept in its slot; after setRegistrarCredits, two credits and the next RegisterName nonce are spent by a registration on credit", async () => {
      const f = await upgraded()
      expect(await f.sponsor.read.registrarCredits([registrar.address])).toBe(
        0n,
      )
      expect(await registrarAllowance(f.sponsor.address)).toBe(
        ALLOWANCE - PRICE,
      )
      const reg = registration('creditafter', bob.address)
      await commitUnderGeneralTerms(connection, f.controller, reg, {
        account: bob,
      })
      await expect(
        f.sponsor.write.registerWithCredit(
          await signRegistration(connection, f.sponsor, reg),
          { account: registrar },
        ),
      ).toBeRevertedWithCustomError('InsufficientCredits')
      await f.sponsor.write.setRegistrarCredits([registrar.address, 3], {
        account: guardian,
      })
      await registerWithCredit(connection, f.sponsor, reg, {
        account: registrar,
      })
      expect(await f.sponsor.read.registrarCredits([registrar.address])).toBe(
        1n,
      )
      expect(await f.sponsor.read.nonces([bob.address])).toBe(2n)
    })
  })
})
