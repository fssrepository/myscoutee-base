package com.raxim.myscoutee.domain.accounts.repository;

import java.util.stream.Stream;
import org.springframework.data.mongodb.repository.Query;
import com.raxim.myscoutee.domain.accounts.document.Users;

public interface UsersRepository extends AccountProfiles<Users> {
    @Override default Users newProfile() { return new Users(); }

    @Query(value = "{ 'workspaceGroupId': null }", fields = "{ 'userId': 1, 'workspaceGroupId': 1, 'name': 1, 'age': 1, "
            + "'city': 1, 'initials': 1, 'images': 1, 'gender': 1, 'statusText': 1, 'completion': 1, 'profileFormVersion': 1, "
            + "'status': 1, 'profileStatus': 1, 'deletedAtIso': 1, 'hostTier': 1, 'operator': 1, 'locationCoordinates': 1 }",
            sort = "{ 'name': 1, 'userId': 1 }", collation = "{ 'locale': 'en', 'strength': 2 }")
    Stream<Users> findDemoSelectorProfiles();
}
