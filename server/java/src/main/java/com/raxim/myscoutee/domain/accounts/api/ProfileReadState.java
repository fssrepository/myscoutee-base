package com.raxim.myscoutee.domain.accounts.api;
import com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserMenuCountersDto;
public interface ProfileReadState extends ChatCounters.Lookup<com.raxim.myscoutee.domain.accounts.dto.AuthDtos.UserChatCountersDto> {
    UserMenuCountersDto queryMenuCounters(String userId);
}
