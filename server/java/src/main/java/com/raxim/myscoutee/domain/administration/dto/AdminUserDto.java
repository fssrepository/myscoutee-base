package com.raxim.myscoutee.domain.administration.dto;

import java.util.List;

public record AdminUserDto(
            String id,
            String name,
            String initials,
            String email,
            String headline,
            String about,
            List<String> images) {}
