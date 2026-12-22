pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        if (providers.gradleProperty("mobile.store").orNull == "huawei") {
            exclusiveContent {
                forRepository { maven { url = uri("https://developer.huawei.com/repo/") } }
                filter { includeGroupByRegex("com[.]huawei([.].*)?") }
            }
        }
    }
}

rootProject.name = "myscoutee-android"
include(":app")
