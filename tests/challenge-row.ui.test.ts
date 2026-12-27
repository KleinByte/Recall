// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { defineComponent, ref } from "vue"
import { describe, expect, it, vi } from "vitest"
import ChallengeRow from "../src/components/ChallengeRow.vue"
import ChallengesPage from "../src/pages/ChallengesPage.vue"
import { focusChallengeId } from "../src/helpers/navigation"
import type { ChallengeRow as ChallengeRowType } from "../src/types/stats"

const listChallenges = vi.hoisted(() => vi.fn())
vi.mock("../src/helpers/api", () => ({
  api: { listChallenges, getPinnedChallenges: async () => [], on: () => () => undefined },
}))
vi.mock("../src/helpers/navigation", async () => ({
  focusChallengeId: (await import("vue")).ref(null),
  openChampion: vi.fn(),
}))

const challenge: ChallengeRowType = {
  challengeId: 101_301,
  puuid: "owner",
  name: "Jack of All Champs",
  description: "Win with different champions.",
  category: "EXPERTISE",
  idListType: "CHAMPION",
  gameModes: "[]",
  currentLevel: "GOLD",
  nextLevel: "PLATINUM",
  currentValue: 48,
  currentThreshold: 30,
  nextThreshold: 50,
  thresholds: "{}",
  percentile: 12.5,
  pointsAwarded: 40,
  isCapstone: 0,
  isApex: 0,
  isRetired: 0,
  parentId: null,
  iconPath: null,
  completedIds: "[1,2]",
  updatedAt: 1,
}

describe("ChallengeRow disclosure", () => {
  it("counts unique eligible picks and shows Classic entries even without a live roster", async () => {
    listChallenges.mockResolvedValue([{
      ...challenge, availableIds: "[22,60022,51]", completedIds: "[22,22]",
    }])
    const wrapper = mount(ChallengesPage, {
      props: { champions: null, connected: false, showChampionNames: true },
      global: { stubs: { FontAwesomeIcon: true } },
    })
    await flushPromises()
    await wrapper.get("button.row-main").trigger("click")
    expect(wrapper.get(".facts").text()).toContain("1 / 3")
    expect(wrapper.get(".champion-section").text()).toContain("Still needed (2)")
    expect(wrapper.findAll(".champion:not(.done)").map((button) => button.text()))
      .toEqual(["Ashe (Classic)", "Caitlyn"])
    expect(wrapper.get(".champion.done").text()).toBe("Ashe")
    wrapper.unmount()
  })

  it("opens a filtered-out archived row for reference without listing still-needed champions", async () => {
    listChallenges.mockResolvedValue([{
      ...challenge, category: "LEGACY", availableIds: "[]", completedIds: "[60022]",
    }])
    const wrapper = mount(ChallengesPage, {
      props: { champions: null, connected: false, showChampionNames: true },
      global: { stubs: { FontAwesomeIcon: true } },
    })
    await flushPromises()
    expect(wrapper.find("button.row-main").exists()).toBe(false)
    focusChallengeId.value = challenge.challengeId
    await flushPromises()
    expect(wrapper.get(".champion.done").text()).toBe("Ashe (Classic)")
    expect(wrapper.text()).not.toContain("Still needed")
    wrapper.unmount()
  })

  it("keeps its button and details region linked while it opens and closes", async () => {
    const Harness = defineComponent({
      components: { ChallengeRow },
      setup() {
        return { challenge, expanded: ref(false) }
      },
      template: `
        <ChallengeRow
          :challenge="challenge"
          :expanded="expanded"
          @toggle="expanded = !expanded"
        />
      `,
    })
    const wrapper = mount(Harness, {
      global: { stubs: { FontAwesomeIcon: true } },
    })

    const trigger = wrapper.get("button.row-main")
    expect(trigger.attributes("aria-expanded")).toBe("false")
    expect(trigger.attributes("aria-controls")).toBe("challenge-details-101301")
    expect(wrapper.find("#challenge-details-101301").exists()).toBe(false)

    await trigger.trigger("click")

    expect(trigger.attributes("aria-expanded")).toBe("true")
    const details = wrapper.get("#challenge-details-101301")
    expect(details.attributes("role")).toBe("region")
    expect(details.attributes("aria-label")).toBe("Jack of All Champs details")

    await trigger.trigger("click")

    expect(trigger.attributes("aria-expanded")).toBe("false")
    expect(wrapper.find("#challenge-details-101301").exists()).toBe(false)
  })

  it("shows every capstone descendant and opens a selected member", async () => {
    const capstone = {
      ...challenge,
      challengeId: 200_000,
      name: "Mastermind",
      isCapstone: 1,
      idListType: "NONE",
    }
    const nestedCapstone = {
      ...challenge,
      challengeId: 200_100,
      name: "Cornerstone",
      isCapstone: 1,
      parentId: 200_000,
    }
    const completed = {
      ...challenge,
      challengeId: 200_101,
      name: "Clutch Plays",
      nextLevel: null,
      nextThreshold: null,
      parentId: 200_100,
    }
    const retired = {
      ...challenge,
      challengeId: 200_102,
      name: "Archived Objective",
      isRetired: 1,
      parentId: 200_100,
    }

    const wrapper = mount(ChallengeRow, {
      props: {
        challenge: capstone,
        expanded: true,
        members: [nestedCapstone, completed, retired],
      },
      global: { stubs: { FontAwesomeIcon: true } },
    })

    expect(wrapper.findAll(".member-card")).toHaveLength(3)
    expect(wrapper.text()).toContain("Cornerstone")
    expect(wrapper.text()).toContain("Clutch Plays")
    expect(wrapper.text()).toContain("Archived Objective")

    await wrapper.findAll(".member-card")[1].trigger("click")
    expect(wrapper.emitted("openMember")).toEqual([[200_101]])
  })
})
