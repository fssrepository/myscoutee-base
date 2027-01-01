package com.raxim.myscoutee.domain.chat.controller;

import java.util.Map;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import com.raxim.myscoutee.domain.chat.service.ChatAccessService;

@RestController
public class ChatAccessController {
    private final ChatAccessService access;

    public ChatAccessController(ChatAccessService access) {
        this.access = access;
    }

    @PostMapping("/activities/chats/{id}/leave")
    public Map<String, Object> leave(@PathVariable("id") String id) {
        return access.leave(id);
    }

    @GetMapping("/navigator/chat-access")
    public Map<String, Object> snapshot() {
        return access.snapshot();
    }

    @PutMapping("/navigator/chat-access/{userId}")
    public Map<String, Object> change(@PathVariable("userId") String target,
            @RequestBody ChatAccessService.Command command) {
        return access.change(target.trim(), command);
    }

    @GetMapping("/navigator/contacts/blocked")
    public Map<String, Object> blocked(@RequestParam(value = "cursor", required = false) String cursor,
            @RequestParam(value = "limit", required = false) Integer limit,
            @RequestParam Map<String, String> params) {
        ChatsController.PageFlags.from(params);
        return blocked(cursor, limit);
    }

    public Map<String, Object> blocked(String cursor, Integer limit) {
        return access.blocked(cursor, limit);
    }

    @ExceptionHandler(DataAccessException.class)
    @ResponseStatus(HttpStatus.SERVICE_UNAVAILABLE)
    public void unavailable() {}
}
