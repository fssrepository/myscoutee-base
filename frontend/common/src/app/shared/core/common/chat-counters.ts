import type { UserChatCountersDto, UserSupportCaseCountersDto } from '../contracts/accounts/user.interface';

export function transportCount(value: unknown): number {
  return Math.max(0, Math.trunc(Number(value) || 0));
}

export function supportCaseCounters(
  counters: UserSupportCaseCountersDto | null | undefined, count = transportCount
) {
  return {
    pending: count(counters?.pending),
    warned: count(counters?.warned),
    picked: count(counters?.picked),
    solved: count(counters?.solved),
    blocked: count(counters?.blocked),
    all: count(counters?.all)
  };
}

export function chatCounters(counters: UserChatCountersDto | null | undefined, count = transportCount) {
  return {
    all: count(counters?.all),
    appSupport: count(counters?.appSupport),
    contacts: count(counters?.contacts),
    supportCases: supportCaseCounters(counters?.supportCases, count)
  };
}
