package com.raxim.myscoutee.domain.platform.repository;

import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.repository.NoRepositoryBean;

import com.raxim.myscoutee.domain.platform.document.DeploymentView;

@NoRepositoryBean
public interface DeploymentConfigurations<T extends DeploymentView> extends MongoRepository<T, String> {
}
