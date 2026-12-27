plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.eightitcafe.printagent"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.eightitcafe.printagent"
        minSdk = 29 // Android 10+ (BYJU'S LearnOS tablet compatibility)
        targetSdk = 34
        versionCode = 3
        versionName = "1.2.0-seamless"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            applicationIdSuffix = ".debug"
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        viewBinding = true
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("com.google.android.material:material:1.11.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.lifecycle:lifecycle-service:2.7.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")

    // JSON parsing, password verification & WebSocket client
    implementation("org.json:json:20231013")
    implementation("org.mindrot:jbcrypt:0.4")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // Embedded HTTP & WebSocket server (Phase B Hybrid Android POS Gateway)
    implementation("io.ktor:ktor-server-core-jvm:2.3.12")
    implementation("io.ktor:ktor-server-cio-jvm:2.3.12")
    implementation("io.ktor:ktor-server-websockets-jvm:2.3.12")

    // QR Code generation for waiter device discovery
    implementation("com.google.zxing:core:3.5.3")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.xerial:sqlite-jdbc:3.46.1.3")
    androidTestImplementation("androidx.test.ext:junit:1.1.5")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.1")
}

tasks.register("syncFrontendAssets") {
    val distDir = rootProject.file("../frontend/dist")
    val targetDir = file("src/main/assets/frontend")
    doLast {
        if (distDir.resolve("index.html").exists()) {
            delete(targetDir)
            copy {
                from(distDir)
                into(targetDir)
            }
            logger.lifecycle("Synced fresh production frontend assets from ${distDir.absolutePath} -> ${targetDir.absolutePath}")
        } else {
            logger.warn("frontend/dist/index.html not found; keeping existing bundled assets.")
        }
    }
}

tasks.named("preBuild") {
    dependsOn("syncFrontendAssets")
}
