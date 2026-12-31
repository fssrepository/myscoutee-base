import java.net.URI
import java.util.Properties

plugins {
    id("com.android.application")
    id("com.google.gms.google-services") apply false
}

val huawei = providers.gradleProperty("mobile.store").orNull == "huawei"
val appDir = file(providers.gradleProperty("mobile.app").get())
val framework = providers.environmentVariable("FRONTEND_FRAMEWORK").orNull.orEmpty().ifEmpty { "angular" }
require(framework in setOf("angular", "react")) { "Expected FRONTEND_FRAMEWORK=angular or react" }
val web = appDir.resolve("../../$framework").canonicalFile
val huaweiDir = appDir.resolve("../huawei").canonicalFile
val config = Properties().apply {
    appDir.resolve("../app.properties").inputStream().use { load(it) }
    appDir.resolve("app.properties").inputStream().use { load(it) }
}
val mobilePackage = config.getProperty("applicationId")
val mobileVersion = providers.environmentVariable("MYSCOUTEE_VERSION").orNull
    ?: (groovy.json.JsonSlurper().parse(web.resolve("package.json")) as Map<*, *>)["version"] as String
val googleConfig = appDir.resolve("app/google-services.json")
if (googleConfig.isFile) {
    apply(plugin = "com.google.gms.google-services")
    androidComponents.onVariants { variant ->
        val name = variant.name.replaceFirstChar { it.uppercase() }
        tasks.named<com.google.gms.googleservices.GoogleServicesTask>("process${name}GoogleServices") {
            googleServicesJsonFiles.set(listOf(googleConfig))
        }
    }
}
layout.buildDirectory.set(appDir.resolve("app/build"))
val huaweiConfig = huaweiDir.resolve("agconnect-services.json")
val huaweiClient = if (huawei && huaweiConfig.isFile) {
    val services = groovy.json.JsonSlurper().parse(huaweiConfig) as Map<*, *>
    val client = services["client"] as Map<*, *>
    val app = (services["appInfos"] as? List<*>)?.filterIsInstance<Map<*, *>>()
        ?.firstOrNull { it["package_name"] == mobilePackage }
        ?: client.takeIf { it["package_name"] == mobilePackage }
        ?: error("Huawei package name does not match $mobilePackage")
    listOf("app_id", "cp_id", "product_id").associateWith { key ->
        val value = if (key == "app_id") app[key] else client[key]
        value?.toString()?.takeIf { it.matches(Regex("[0-9]+")) }
            ?: error("Missing or invalid Huawei client.$key")
    }
} else emptyMap()

if (huawei) {
    layout.buildDirectory.set(huaweiDir.resolve("build"))
}

fun configuredOrigin(profile: String): String {
    val profileFile = appDir.resolve(".env.${profile}")
    require(profileFile.isFile) {
        "Missing ${profileFile.name}; define MOBILE_ORIGIN in the profile config"
    }
    val profileProperties = Properties().apply {
        profileFile.inputStream().use { load(it) }
    }
    val defaultOrigin = profileProperties.getProperty("MOBILE_ORIGIN")?.trim()
    require(!defaultOrigin.isNullOrBlank()) {
        "${profileFile.name} must define MOBILE_ORIGIN"
    }
    val value = providers.gradleProperty("mobile.origin").orElse(defaultOrigin).get().trimEnd('/')
    val uri = URI(value)
    require(profile == "local" || uri.scheme == "https") { "Use HTTPS outside the local profile" }
    require(uri.scheme in setOf("http", "https") && !uri.host.isNullOrBlank()) {
        "mobile.origin in .env.${profile} must be an absolute HTTP(S) origin"
    }
    require(uri.rawPath.isNullOrEmpty() || uri.rawPath == "/") {
        "mobile.origin in .env.${profile} must not contain a path"
    }
    require(uri.rawQuery == null && uri.rawFragment == null && uri.userInfo == null) {
        "mobile.origin in .env.${profile} must not contain credentials, a query, or a fragment"
    }
    return value
}

fun buildConfigString(value: String): String = "\"${value.replace("\\", "\\\\").replace("\"", "\\\"")}\""

val localOrigin = configuredOrigin("local")
val devOrigin = configuredOrigin("dev")
val prodOrigin = configuredOrigin("prod")
val signRelease = providers.environmentVariable("ANDROID_SIGN").orElse("false").get().toBooleanStrict()
val signingPropertiesFile = appDir.resolve("keystore.properties")
val signingProperties = Properties().apply {
    if (signRelease && signingPropertiesFile.isFile) {
        signingPropertiesFile.inputStream().use { load(it) }
    }
}
val hasReleaseSigning = listOf("storeFile", "storePassword", "keyAlias", "keyPassword")
    .all { !signingProperties.getProperty(it).isNullOrBlank() }

android {
    namespace = "com.myscoutee.mobile"
    compileSdk = 36

    defaultConfig {
        applicationId = mobilePackage
        minSdk = 26
        targetSdk = 36
        versionCode = providers.environmentVariable("ANDROID_VERSION_CODE").orNull?.toInt()
            ?: config.getProperty("versionCode").toInt()
        manifestPlaceholders["appLabel"] = config.getProperty("appName")
        manifestPlaceholders["screenOrientation"] =
            if (config.getProperty("portraitOnly").toBoolean()) "portrait" else "unspecified"
        buildConfigField("boolean", "FIREBASE_CONFIGURED", googleConfig.isFile.toString())
        buildConfigField("String", "RELEASE_URL", buildConfigString(config.getProperty("releaseUrl")))
        val paths = config.getProperty("serverPaths", "").split(',').filter { it.isNotBlank() }
        buildConfigField("String[]", "SERVER_PATHS", paths.joinToString(",", "{", "}") { buildConfigString(it) })
        buildConfigField("boolean", "HUAWEI_STORE", huawei.toString())
        versionName = mobileVersion
    }

    val providerDir = if (huawei) {
        appDir.resolve("../node_modules/@fssrepository/myscoutee-base-huawei/src/main").also {
            require(it.isDirectory) { "Install the Huawei package before selecting the Huawei store" }
        }
    } else file("src/google")
    val extension = if (huawei) huaweiDir.resolve("src/main") else appDir.resolve("app/src/main")
    sourceSets.getByName("main") {
        java.directories.add(extension.resolve("java").path)
        assets.directories.add(layout.buildDirectory.dir("generated/web").get().asFile.path)
        res.directories.add(layout.buildDirectory.dir("generated/branding").get().asFile.path)
    }
    sourceSets.getByName("main").java.directories.add(providerDir.resolve("java").path)
    if (huawei) {
        defaultConfig {
            for (key in listOf("app_id", "cp_id", "product_id")) {
                buildConfigField("String", "HUAWEI_" + key.uppercase(), buildConfigString(huaweiClient[key].orEmpty()))
            }
            manifestPlaceholders["huaweiAppId"] = huaweiClient["app_id"].orEmpty()
        }
    }
    flavorDimensions += "server"
    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = appDir.resolve(signingProperties.getProperty("storeFile"))
                storePassword = signingProperties.getProperty("storePassword")
                keyAlias = signingProperties.getProperty("keyAlias")
                keyPassword = signingProperties.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        getByName("release") {
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    productFlavors {
        create("local") {
            dimension = "server"
            buildConfigField("String", "APP_ORIGIN", buildConfigString(localOrigin))
            manifestPlaceholders["allowCleartextTraffic"] = "true"
        }
        create("dev") {
            dimension = "server"
            buildConfigField("String", "APP_ORIGIN", buildConfigString(devOrigin))
            manifestPlaceholders["allowCleartextTraffic"] = "false"
        }
        create("prod") {
            dimension = "server"
            buildConfigField("String", "APP_ORIGIN", buildConfigString(prodOrigin))
            manifestPlaceholders["allowCleartextTraffic"] = "false"
        }
    }

    productFlavors.all {
        sourceSets.getByName(name).apply {
            manifest.srcFile(providerDir.resolve("AndroidManifest.xml"))
            res.directories.add(extension.resolve("res").path)
        }
    }

    buildFeatures {
        buildConfig = true
    }
}

tasks.configureEach {
    if (huawei && name.matches(Regex("pre.+ReleaseBuild"))) {
        doFirst {
            check(huaweiClient.isNotEmpty()) { "Huawei release requires huawei/agconnect-services.json" }
        }
    }
    if (name.matches(Regex("(assemble|bundle).+Release"))) {
        doFirst {
            check(!signRelease || googleConfig.isFile || !config.getProperty("requireFirebase").toBoolean()) {
                "This app requires its own android/app/google-services.json for release"
            }
            check(!signRelease || hasReleaseSigning) {
                "Missing Android release signing credentials in android/keystore.properties"
            }
        }
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation(platform("com.google.firebase:firebase-bom:35.2.0"))
    implementation("com.google.firebase:firebase-auth")
    if (huawei) {
        implementation("com.huawei.hms:push:6.13.0.302")
        implementation("com.huawei.agconnect:agconnect-core:1.9.6.300")
    } else {
        implementation("com.google.firebase:firebase-messaging")
    }
}

val syncFrontend by tasks.registering(Sync::class) {
    val prod = web.resolve("prod")
    from(prod)
    into(layout.buildDirectory.dir("generated/web/www"))
    doFirst {
        check(prod.resolve("index.html").isFile) { "Build $framework/prod before packaging Android" }
        val stamp = groovy.json.JsonSlurper().parse(prod.resolve("app-version.json")) as Map<*, *>
        check(stamp["version"] == mobileVersion) { "Web and Android versions differ" }
    }
    inputs.property("mobileVersion", mobileVersion)
}

val syncLauncher by tasks.registering(Sync::class) {
    from(web.resolve("prod/assets/icon/android-chrome-512x512.png"))
    into(layout.buildDirectory.dir("generated/branding/drawable-nodpi"))
    rename { "ic_launcher.png" }
}

tasks.named("preBuild").configure {
    dependsOn(syncFrontend, syncLauncher)
}
