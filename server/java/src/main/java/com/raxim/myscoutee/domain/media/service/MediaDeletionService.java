package com.raxim.myscoutee.domain.media.service;

import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.stereotype.Service;
import com.raxim.myscoutee.domain.media.config.MediaStorageProperties;

@Service
public class MediaDeletionService extends MediaDeletionProcessor {
    public MediaDeletionService(MongoTemplate mongo, MediaObjectStoreClient objects, MediaStorageProperties properties) {
        super(mongo, objects, properties, false);
    }
}
